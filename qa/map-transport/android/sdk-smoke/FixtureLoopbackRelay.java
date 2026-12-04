import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/** Relays up to three synthetic TLS connections without terminating TLS in the guest. */
public final class FixtureLoopbackRelay {
  static final int DIRECTION_LIMIT = 65_536;
  private static final boolean TRACE = "1".equals(System.getenv("TRIP_ANDROID_FIXTURE_TRACE"));
  private static long traceSequence;

  public static void main(String[] args) throws IOException, InterruptedException {
    if ((args.length != 1 && !(args.length == 2 && ("--raster-tile".equals(args[1]) || "--multi-zoom".equals(args[1]))))
        || !args[0].matches("[1-9][0-9]{3,4}")) {
      throw new IllegalArgumentException("Usage: FixtureLoopbackRelay <fixture port> [--raster-tile | --multi-zoom]");
    }
    int port = Integer.parseInt(args[0]);
    if (port < 1024 || port > 65535) throw new IllegalArgumentException("Invalid fixture port");
    try (ServerSocket listener = new ServerSocket()) {
      listener.bind(new InetSocketAddress("127.0.0.1", port), 1);
      System.out.println("RELAY_READY port=" + port);
      InetSocketAddress upstream = new InetSocketAddress("10.0.2.2", port);
      if (args.length == 1) {
        System.out.println("RELAY_COMPLETE forwarded=" + relayOnce(listener, upstream, 30_000));
      } else {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
        int connections = "--multi-zoom".equals(args[1]) ? 3 : 2;
        int bytes = connections == 3 ? relayThree(listener, upstream, deadline)
            : relayConnection(listener, upstream, deadline, false) + relayConnection(listener, upstream, deadline, true);
        System.out.println("RELAY_COMPLETE connections=" + connections + " forwarded=" + bytes);
      }
    }
  }

  static int relayOnce(ServerSocket listener, InetSocketAddress target, int timeoutMillis)
      throws IOException, InterruptedException {
    long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis);
    return relayConnection(listener, target, deadline, true);
  }

  private static int relayConnection(ServerSocket listener, InetSocketAddress target, long deadline, boolean last)
      throws IOException, InterruptedException {
    listener.setSoTimeout(remainingMillis(deadline));
    try (Socket client = listener.accept()) {
      if (last) listener.close();
      return forward(client, target, deadline, 0);
    }
  }

  static int relayThree(ServerSocket listener, InetSocketAddress target, long deadline)
      throws IOException, InterruptedException {
    // Both tile clients may open TLS before either finishes its exchange.
    ExecutorService connections = Executors.newFixedThreadPool(3);
    ExecutorCompletionService<Integer> transfers = new ExecutorCompletionService<>(connections);
    List<Socket> clients = new ArrayList<>(3);
    try {
      while (clients.size() < 3) {
        listener.setSoTimeout(remainingMillis(deadline));
        Socket client = listener.accept();
        clients.add(client);
        int connection = clients.size();
        trace(connection, "accepted");
        transfers.submit(() -> {
          try (Socket owned = client) {
            int forwarded = forward(owned, target, deadline, connection);
            trace(connection, "completed bytes=" + forwarded);
            return forwarded;
          } catch (IOException | InterruptedException error) {
            trace(connection, "failed type=" + error.getClass().getSimpleName());
            throw error;
          }
        });
      }
      listener.close();
      int total = 0;
      IOException failure = null;
      for (int i = 0; i < clients.size(); i++) {
        Future<Integer> finished = nextTransfer(transfers, deadline);
        try {
          total += finished.get();
        } catch (ExecutionException error) {
          // Let healthy connections finish within the same deadline before failing the run.
          IOException connectionFailure = new IOException("Fixture relay connection failed", error.getCause());
          if (failure == null) failure = connectionFailure;
          else failure.addSuppressed(connectionFailure);
        }
      }
      if (failure != null) throw failure;
      return total;
    } finally {
      connections.shutdownNow();
      for (Socket client : clients) {
        try { client.close(); } catch (IOException ignored) { /* Close all captured sockets. */ }
      }
      if (!connections.awaitTermination(3, TimeUnit.SECONDS)) throw new IOException("Fixture connections did not terminate");
    }
  }

  private static int forward(Socket client, InetSocketAddress target, long deadline, int connection)
      throws IOException, InterruptedException {
    ExecutorService workers = Executors.newFixedThreadPool(2);
    try (Socket upstream = new Socket()) {
      upstream.connect(target, Math.min(2_000, remainingMillis(deadline)));
      trace(connection, "upstream-connected");
      ExecutorCompletionService<Integer> transfers = new ExecutorCompletionService<>(workers);
      transfers.submit(() -> copy(client, upstream, connection, "client"));
      transfers.submit(() -> copy(upstream, client, connection, "upstream"));
      try {
        return await(transfers, deadline) + await(transfers, deadline);
      } finally {
        trace(connection, "relay-close-upstream");
      }
    } finally {
      try {
        // Closing both ends releases socket reads when a peer misses the deadline.
        trace(connection, "relay-close-client");
        client.close();
      } finally {
        workers.shutdownNow();
        if (!workers.awaitTermination(2, TimeUnit.SECONDS)) throw new IOException("Fixture relay workers did not terminate");
      }
    }
  }

  static int copy(Socket from, Socket to, int connection, String direction) throws IOException {
    InputStream input = from.getInputStream();
    OutputStream output = to.getOutputStream();
    byte[] buffer = new byte[4096];
    int forwarded = 0;
    long lastWrite = 0;
    String operation = "read";
    try {
      while (true) {
        operation = "read";
        int read = input.read(buffer, 0, Math.min(buffer.length, DIRECTION_LIMIT - forwarded + 1));
        if (read == -1) {
          trace(connection, direction + "-read-eof bytes=" + forwarded + " lastWriteNs=" + lastWrite);
          operation = "shutdown-output";
          trace(connection, direction + "-shutdown-output-start");
          to.shutdownOutput();
          trace(connection, direction + "-shutdown-output-done");
          return forwarded;
        }
        operation = "write";
        if (read > DIRECTION_LIMIT - forwarded) throw new IOException("Fixture relay byte limit exceeded");
        output.write(buffer, 0, read);
        if (TRACE && connection != 0) lastWrite = System.nanoTime();
        if (forwarded == 0) trace(connection, direction + "-first-bytes");
        forwarded += read;
      }
    } catch (IOException error) {
      if (connection != 0 && "upstream".equals(direction) && "shutdown-output".equals(operation)
          && forwarded > 0 && error.getMessage() != null
          && error.getMessage().startsWith("shutdown failed: ENOTCONN (")) {
        // The response reached EOF and every write succeeded. The peer has already closed.
        // The other copy still has to finish, and the runner checks the actual stored payloads.
        trace(connection, "upstream-output-already-disconnected bytes=" + forwarded);
        return forwarded;
      }
      trace(connection, direction + "-" + operation + "-failed bytes=" + forwarded
          + " lastWriteNs=" + lastWrite + " type=" + error.getClass().getSimpleName() + " message=" + error.getMessage());
      throw error;
    }
  }

  private static void trace(int connection, String event) {
    if (TRACE && connection != 0) {
      synchronized (FixtureLoopbackRelay.class) {
        System.err.println("RELAY_TRACE epochMs=" + System.currentTimeMillis() + " connection=" + connection
            + " event=" + event + " seq=" + (++traceSequence) + " monoNs=" + System.nanoTime());
      }
    }
  }

  private static int await(ExecutorCompletionService<Integer> transfers, long deadline)
      throws IOException, InterruptedException {
    Future<Integer> finished = nextTransfer(transfers, deadline);
    try {
      return finished.get();
    } catch (ExecutionException error) {
      throw new IOException("Fixture relay transfer failed", error.getCause());
    }
  }

  private static Future<Integer> nextTransfer(ExecutorCompletionService<Integer> transfers, long deadline)
      throws SocketTimeoutException, InterruptedException {
    Future<Integer> finished = transfers.poll(remainingMillis(deadline), TimeUnit.MILLISECONDS);
    if (finished == null) throw new SocketTimeoutException("Fixture relay deadline exceeded");
    return finished;
  }

  private static int remainingMillis(long deadline) throws SocketTimeoutException {
    long remaining = deadline - System.nanoTime();
    if (remaining <= 0) throw new SocketTimeoutException("Fixture relay deadline exceeded");
    return (int) Math.max(1, TimeUnit.NANOSECONDS.toMillis(remaining));
  }
}
