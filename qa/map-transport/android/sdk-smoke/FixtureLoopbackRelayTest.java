import com.sun.net.httpserver.HttpsServer;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.util.Arrays;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManagerFactory;

public final class FixtureLoopbackRelayTest {
  private static void require(boolean condition, String description) {
    if (!condition) throw new AssertionError(description);
  }

  private static ServerSocket listen() throws IOException {
    ServerSocket listener = new ServerSocket();
    listener.bind(new InetSocketAddress("127.0.0.1", 0));
    listener.setSoTimeout(3_000);
    return listener;
  }

  private static SSLContext trust(Path certificate) throws Exception {
    Certificate fixture;
    try (InputStream input = Files.newInputStream(certificate)) {
      fixture = CertificateFactory.getInstance("X.509").generateCertificate(input);
    }
    KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
    store.load(null, null);
    store.setCertificateEntry("fixture", fixture);
    TrustManagerFactory trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    trust.init(store);
    SSLContext tls = SSLContext.getInstance("TLS");
    tls.init(null, trust.getTrustManagers(), null);
    return tls;
  }

  private static void tls(ExecutorService work, Path keyStore, Path certificate) throws Exception {
    HttpsServer server = FixtureStyleServer.bind(keyStore, 0);
    try (ServerSocket listener = listen()) {
      server.start();
      int port = listener.getLocalPort();
      Future<Integer> relay = work.submit(() -> FixtureLoopbackRelay.relayOnce(listener, server.getAddress(), 5_000));
      try (SSLSocket client = (SSLSocket) trust(certificate).getSocketFactory().createSocket("127.0.0.1", port)) {
        client.setSoTimeout(3_000);
        SSLParameters params = client.getSSLParameters();
        params.setEndpointIdentificationAlgorithm("HTTPS");
        client.setSSLParameters(params);
        client.getOutputStream().write(("GET /resource/style/sdk HTTP/1.1\r\nHost: 127.0.0.1:" + port
            + "\r\nUser-Agent: TripPainting-Android-Map-QA/1\r\nAccept-Encoding: identity\r\n\r\n")
            .getBytes(StandardCharsets.US_ASCII));
        String response = new String(client.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        int body = response.indexOf("\r\n\r\n");
        require(body > 0 && response.startsWith("HTTP/1.1 200 ") && response.substring(body + 4).length() == 124,
            "exact HTTP status and body size through TLS");
        require(response.contains("\"id\":\"fixture-background\"") && response.contains("#177878"), "synthetic style through TLS");
      }
      int forwarded = relay.get(3, TimeUnit.SECONDS);
      require(forwarded > 124 && listener.isClosed(), "one connection, including TLS framing");
      System.out.println("Fixture relay PASS: retained certificate and synthetic HTTPS style");
    } finally {
      server.stop(0);
    }
  }

  private static void byteLimit(ExecutorService work) throws Exception {
    try (ServerSocket listener = listen(); ServerSocket target = listen()) {
      int port = listener.getLocalPort();
      Future<Integer> relay = work.submit(() -> FixtureLoopbackRelay.relayOnce(listener, (InetSocketAddress) target.getLocalSocketAddress(), 5_000));
      try (Socket client = new Socket("127.0.0.1", port); Socket upstream = target.accept()) {
        upstream.setSoTimeout(3_000);
        client.getOutputStream().write(new byte[FixtureLoopbackRelay.DIRECTION_LIMIT + 1]);
        require(upstream.getInputStream().readAllBytes().length <= FixtureLoopbackRelay.DIRECTION_LIMIT,
            "relay cannot forward over its limit");
        try {
          relay.get(3, TimeUnit.SECONDS);
          throw new AssertionError("relay accepted an oversized transfer");
        } catch (ExecutionException expected) {
          require(expected.getCause().getCause() instanceof IOException
              && expected.getCause().getCause().getMessage().contains("byte limit"), "byte limit caused the failure");
        }
      }
    }
    System.out.println("Fixture relay PASS: excessive bytes stopped");
  }

  private static void deadline(ExecutorService work) throws Exception {
    try (ServerSocket listener = listen(); ServerSocket target = listen()) {
      int port = listener.getLocalPort();
      Future<Integer> relay = work.submit(() -> FixtureLoopbackRelay.relayOnce(listener, (InetSocketAddress) target.getLocalSocketAddress(), 600));
      try (Socket client = new Socket("127.0.0.1", port); Socket upstream = target.accept()) {
        try {
          relay.get(3, TimeUnit.SECONDS);
          throw new AssertionError("relay accepted an idle connection");
        } catch (ExecutionException expected) {
          require(expected.getCause() instanceof SocketTimeoutException, "deadline caused the failure");
        }
        client.setSoTimeout(1_000);
        upstream.setSoTimeout(1_000);
        require(client.getInputStream().read() == -1 && upstream.getInputStream().read() == -1, "deadline closes both sockets");
      }
    }
    System.out.println("Fixture relay PASS: idle deadline closes both sockets");
  }

  private static void concurrentConnections(ExecutorService work) throws Exception {
    try (ServerSocket listener = listen(); ServerSocket target = listen()) {
      int port = listener.getLocalPort();
      Future<Integer> relay = work.submit(() -> FixtureLoopbackRelay.relayThree(listener,
          (InetSocketAddress) target.getLocalSocketAddress(), System.nanoTime() + TimeUnit.SECONDS.toNanos(5)));
      try (Socket first = new Socket("127.0.0.1", port); Socket firstUpstream = target.accept();
           Socket second = new Socket("127.0.0.1", port); Socket secondUpstream = target.accept()) {
        // Leave the first exchange open while the second completes both directions.
        second.setSoTimeout(1_000);
        secondUpstream.setSoTimeout(1_000);
        second.getOutputStream().write(87);
        second.shutdownOutput();
        require(secondUpstream.getInputStream().read() == 87 && secondUpstream.getInputStream().read() == -1,
            "second connection forwards while first remains open");
        secondUpstream.getOutputStream().write(91);
        secondUpstream.shutdownOutput();
        require(second.getInputStream().read() == 91 && second.getInputStream().read() == -1,
            "second response is independent of the first exchange");
        try (Socket third = new Socket("127.0.0.1", port); Socket thirdUpstream = target.accept()) {
          third.shutdownOutput();
          thirdUpstream.shutdownOutput();
        }
        first.shutdownOutput();
        firstUpstream.shutdownOutput();
      }
      require(relay.get(3, TimeUnit.SECONDS) == 2 && listener.isClosed(), "three connections with bounded traffic");
    }
    System.out.println("Fixture relay PASS: a later exchange completes while the first remains open");
  }

  private static void resetDoesNotCancelPeers(ExecutorService work) throws Exception {
    try (ServerSocket listener = listen(); ServerSocket target = listen()) {
      int port = listener.getLocalPort();
      Future<Integer> relay = work.submit(() -> FixtureLoopbackRelay.relayThree(listener,
          (InetSocketAddress) target.getLocalSocketAddress(), System.nanoTime() + TimeUnit.SECONDS.toNanos(8)));
      try (Socket first = new Socket("127.0.0.1", port); Socket firstUpstream = target.accept();
           Socket second = new Socket("127.0.0.1", port); Socket secondUpstream = target.accept();
           Socket third = new Socket("127.0.0.1", port); Socket thirdUpstream = target.accept()) {
        firstUpstream.setSoTimeout(2_000);
        first.getOutputStream().write(73);
        require(firstUpstream.getInputStream().read() == 73, "resetting connection forwarded its request prefix");
        first.setSoLinger(true, 0);
        first.close();
        require(firstUpstream.getInputStream().read() == -1, "the reset closed only its upstream socket");
        try {
          relay.get(700, TimeUnit.MILLISECONDS);
          throw new AssertionError("the relay reported completion while both peers were idle");
        } catch (ExecutionException error) {
          throw new AssertionError("one socket reset terminated the relay while both peers were idle", error);
        } catch (TimeoutException expected) {
          // The coordinator must still be waiting for the two healthy exchanges.
        }
        exchange(second, secondUpstream, 87);
        exchange(third, thirdUpstream, 91);
        try {
          relay.get(3, TimeUnit.SECONDS);
          throw new AssertionError("a failed connection counted as successful relay completion");
        } catch (ExecutionException expected) {
          require(causedByReset(expected) && listener.isClosed(),
              "the aggregate result retains the reset after the healthy exchanges finish");
        }
      }
    }
    System.out.println("Fixture relay PASS: two healthy exchanges completed independently of a reset");
  }

  private static boolean causedByReset(Throwable failure) {
    while (failure != null && !(failure instanceof SocketException)) failure = failure.getCause();
    return failure != null && String.valueOf(failure.getMessage()).contains("reset");
  }

  private static void exchange(Socket client, Socket upstream, int request) throws IOException {
    client.setSoTimeout(2_000);
    upstream.setSoTimeout(2_000);
    client.getOutputStream().write(request);
    client.shutdownOutput();
    require(upstream.getInputStream().read() == request && upstream.getInputStream().read() == -1,
        "healthy request and EOF crossed the relay");
    upstream.getOutputStream().write(request + 1);
    upstream.shutdownOutput();
    require(client.getInputStream().read() == request + 1 && client.getInputStream().read() == -1,
        "healthy response and EOF crossed the relay");
  }

  private static void clientClosesAfterUpstreamEof(ExecutorService work, boolean reset) throws Exception {
    String outcome = reset ? "reset" : "normal";
    System.out.println("Fixture server-first close control: " + outcome);
    byte[] request = new byte[527];
    byte[] response = new byte[1928];
    Arrays.fill(request, (byte) 73);
    Arrays.fill(response, (byte) 79);
    try (ServerSocket listener = listen(); ServerSocket target = listen()) {
      int port = listener.getLocalPort();
      Future<Integer> relay = work.submit(() -> FixtureLoopbackRelay.relayThree(listener,
          (InetSocketAddress) target.getLocalSocketAddress(), System.nanoTime() + TimeUnit.SECONDS.toNanos(8)));
      try (Socket first = new Socket("127.0.0.1", port); Socket firstUpstream = target.accept();
           Socket second = new Socket("127.0.0.1", port); Socket secondUpstream = target.accept();
           Socket third = new Socket("127.0.0.1", port); Socket thirdUpstream = target.accept()) {
        first.setSoTimeout(2_000);
        firstUpstream.setSoTimeout(2_000);
        first.getOutputStream().write(request);
        require(Arrays.equals(firstUpstream.getInputStream().readNBytes(request.length), request),
            "the upstream received the complete request before sending the response");
        firstUpstream.getOutputStream().write(response);
        firstUpstream.shutdownOutput();
        require(Arrays.equals(first.getInputStream().readNBytes(response.length), response)
                && first.getInputStream().read() == -1,
            "the client received the complete response and upstream EOF before closing");
        if (reset) {
          first.setSoLinger(true, 0);
          first.close();
        } else {
          first.shutdownOutput();
          require(firstUpstream.getInputStream().read() == -1, "client EOF crossed the relay");
        }
        exchange(second, secondUpstream, 87);
        exchange(third, thirdUpstream, 91);
        try {
          int forwarded = relay.get(3, TimeUnit.SECONDS);
          require(!reset && forwarded == request.length + response.length + 4,
              "only the normal dual EOF completes the aggregate relay");
        } catch (ExecutionException error) {
          if (!reset || !causedByReset(error)) throw error;
        }
        require(listener.isClosed(), "the relay closed its listener after the outcome");
      }
    }
    System.out.println("Fixture relay PASS: complete response and server EOF before client " + outcome);
  }

  private static void truncatedResponseReset(ExecutorService work) throws Exception {
    try (ServerSocket source = listen(); ServerSocket target = listen();
         Socket relayInput = new Socket("127.0.0.1", source.getLocalPort()); Socket upstream = source.accept();
         Socket relayOutput = new Socket("127.0.0.1", target.getLocalPort()); Socket client = target.accept()) {
      client.setSoTimeout(2_000);
      byte[] prefix = "unfinished".getBytes(StandardCharsets.US_ASCII);
      Future<Integer> copy = work.submit(() -> FixtureLoopbackRelay.copy(relayInput, relayOutput, 1, "upstream"));
      upstream.getOutputStream().write(prefix);
      require(Arrays.equals(client.getInputStream().readNBytes(prefix.length), prefix), "client received only the prefix");
      upstream.setSoLinger(true, 0);
      upstream.close();
      try {
        copy.get(2, TimeUnit.SECONDS);
        throw new AssertionError("read reset was counted as finished response");
      } catch (ExecutionException expected) {
        require(expected.getCause() instanceof SocketException && expected.getCause().getMessage().contains("reset"),
            "truncated response kept its actual read reset");
      }
    }
    System.out.println("Fixture relay PASS: a partial response followed by a read reset remains an error");
  }

  private static void shutdownAfterEof(ExecutorService work, byte[] response, IOException shutdownError,
                                       String direction, boolean accepted) throws Exception {
    try (ServerSocket source = listen(); ServerSocket target = listen();
         Socket relayInput = new Socket("127.0.0.1", source.getLocalPort()); Socket upstream = source.accept();
         Socket relayOutput = new Socket("127.0.0.1", target.getLocalPort()) {
           @Override public void shutdownOutput() throws IOException { throw shutdownError; }
         }; Socket client = target.accept()) {
      client.setSoTimeout(2_000);
      Future<Integer> copy = work.submit(() -> FixtureLoopbackRelay.copy(relayInput, relayOutput, 1, direction));
      upstream.getOutputStream().write(response);
      upstream.shutdownOutput();
      require(Arrays.equals(client.getInputStream().readNBytes(response.length), response), "received the exact bytes before EOF");
      try {
        int forwarded = copy.get(2, TimeUnit.SECONDS);
        require(accepted && forwarded == response.length, "unexpected output shutdown acceptance");
      } catch (ExecutionException error) {
        if (accepted || error.getCause() != shutdownError) throw error;
      }
    }
  }

  private static void outputDisconnectedAfterResponse(ExecutorService work) throws Exception {
    byte[] response = "complete fixture response".getBytes(StandardCharsets.US_ASCII);
    IOException disconnected = new IOException("shutdown failed: ENOTCONN (Transport endpoint is not connected)");
    shutdownAfterEof(work, response, disconnected, "upstream", true);
    shutdownAfterEof(work, new byte[0], disconnected, "upstream", false);
    shutdownAfterEof(work, response, disconnected, "client", false);
    shutdownAfterEof(work, response, new SocketException("Broken pipe"), "upstream", false);
    System.out.println("Fixture relay PASS: only response EOF with forwarded bytes tolerates the Android ENOTCONN shutdown error");
  }

  public static void main(String[] args) throws Exception {
    if (args.length != 2) throw new IllegalArgumentException("Usage: FixtureLoopbackRelayTest <fixture.p12> <fixture.der>");
    ExecutorService work = Executors.newSingleThreadExecutor();
    try {
      tls(work, Path.of(args[0]), Path.of(args[1]));
      byteLimit(work);
      deadline(work);
      concurrentConnections(work);
      resetDoesNotCancelPeers(work);
      truncatedResponseReset(work);
      outputDisconnectedAfterResponse(work);
      clientClosesAfterUpstreamEof(work, false);
      clientClosesAfterUpstreamEof(work, true);
    } finally {
      work.shutdownNow();
      require(work.awaitTermination(3, TimeUnit.SECONDS), "host test executor exits");
    }
  }
}
