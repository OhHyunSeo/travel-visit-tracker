import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import java.awt.Color;
import java.awt.image.BufferedImage;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.imageio.ImageIO;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;

/** Host-only HTTPS server for the isolated Android smoke APK. */
public final class FixtureStyleServer {
  private static final String FIXTURE_AGENT = "TripPainting-Android-Map-QA/1";
  private static final boolean TRACE = Boolean.getBoolean("trip.fixture.trace");
  private static final byte[] STYLE = ("{\"version\":8,\"sources\":{},\"layers\":[{\"id\":\"fixture-background\","
      + "\"type\":\"background\",\"paint\":{\"background-color\":\"#177878\"}}]}")
      .getBytes(StandardCharsets.UTF_8);

  public static void main(String[] args) throws Exception {
    boolean raster = args.length >= 3 && "--raster-tile".equals(args[2]);
    boolean expire = args.length == 4 && "--expire-pack".equals(args[3]);
    boolean recover = args.length == 4 && "--online-recovery".equals(args[3]);
    boolean zoomNine = args.length == 4 && "--rn-recovery-zoom9".equals(args[3]);
    boolean multi = args.length == 4 && "--rn-multi-zoom".equals(args[3]);
    boolean adjacent = args.length == 4 && "--rn-adjacent-tiles".equals(args[3]);
    boolean holdRows = args.length == 4 && "--rn-held-row-tile".equals(args[3]);
    boolean rows = args.length == 4 && ("--rn-row-tiles".equals(args[3]) || holdRows);
    boolean rn = args.length == 4 && ("--rn-recovery".equals(args[3]) || zoomNine || multi || adjacent || rows);
    if (!(args.length == 2 || (raster && (args.length == 3 || expire || recover || rn))) || !args[1].matches("[1-9][0-9]{3,4}")) {
      throw new IllegalArgumentException("Usage: FixtureStyleServer <fixture.p12> <port> [--raster-tile [--expire-pack | --online-recovery | --rn-recovery | --rn-recovery-zoom9 | --rn-multi-zoom | --rn-adjacent-tiles | --rn-row-tiles | --rn-held-row-tile]]");
    }
    int port = Integer.parseInt(args[1]);
    if (port < 1024 || port > 65535) throw new IllegalArgumentException("Invalid fixture port");
    var hold = holdRows ? new SecondTileHold() : null;
    HttpsServer server = bind(Path.of(args[0]), port, raster, expire, recover, rn, zoomNine, multi, adjacent, rows, hold);
    var workers = holdRows ? Executors.newFixedThreadPool(3) : null;
    if (workers != null) server.setExecutor(workers);
    Runtime.getRuntime().addShutdownHook(new Thread(() -> {
      server.stop(0);
      if (workers != null) workers.shutdownNow();
    }));
    server.start();
    System.out.println("STYLE_SERVER_READY port=" + port);
    if (hold != null) {
      var control = new Thread(hold::readControl, "fixture-second-tile-control");
      control.setDaemon(true);
      control.start();
    }
  }

  static HttpsServer bind(Path keyStore, int port) throws Exception {
    return bind(keyStore, port, false, false, false, false, false, false, false, false, null);
  }

  private static HttpsServer bind(Path keyStore, int port, boolean raster, boolean expire, boolean recover, boolean rn, boolean zoomNine, boolean multi, boolean adjacent, boolean rows, SecondTileHold hold) throws Exception {
    String tilePath = rows ? "/resource/tile/9_438_196" : zoomNine || adjacent ? "/resource/tile/9_438_197" : rn ? "/resource/tile/8_219_98" : "/resource/tile/0_0_0";
    int minZoom = zoomNine || adjacent || rows ? 9 : rn ? 8 : 0;
    byte[] style = raster ? rasterStyle(port, minZoom, multi ? 9 : minZoom) : STYLE;
    byte[] tile = raster ? rasterTile(recover || zoomNine ? new Color(52, 121, 206) : new Color(217, 93, 47)) : null;
    byte[] secondTile = multi || adjacent || rows ? rasterTile(new Color(52, 121, 206)) : null;
    char[] password = "fixture-only-password".toCharArray();
    KeyStore keys = KeyStore.getInstance("PKCS12");
    try (InputStream input = Files.newInputStream(keyStore)) {
      keys.load(input, password);
    }
    KeyManagerFactory managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
    managers.init(keys, password);
    SSLContext tls = SSLContext.getInstance("TLS");
    tls.init(managers.getKeyManagers(), null, null);

    // A row-pack download can open both tile connections at once.
    HttpsServer server = HttpsServer.create(new InetSocketAddress("127.0.0.1", port), rows ? 4 : 1);
    server.setHttpsConfigurator(new HttpsConfigurator(tls));
    server.createContext("/", exchange -> {
      String observedPath = "unknown";
      try {
        exchange.getResponseHeaders().set("Connection", "close");
        String path = exchange.getRequestURI().toASCIIString();
        boolean second = ((multi || rows) && "/resource/tile/9_438_197".equals(path))
            || (adjacent && "/resource/tile/9_439_197".equals(path));
        boolean tileRequest = raster && (tilePath.equals(path) || second);
        if (!"/resource/style/sdk".equals(path) && !tileRequest) {
          trace("rejected-path", "unknown");
          System.out.println("REJECTED_STYLE reason=path");
          exchange.sendResponseHeaders(404, -1);
          return;
        }
        observedPath = path;
        trace("request", path);
        if (!"GET".equals(exchange.getRequestMethod())) {
          System.out.println("REJECTED_STYLE reason=method");
          exchange.getResponseHeaders().set("Allow", "GET");
          exchange.sendResponseHeaders(405, -1);
          return;
        }
        Headers request = exchange.getRequestHeaders();
        if (!List.of(FIXTURE_AGENT).equals(request.get("User-Agent"))
            || !List.of("identity").equals(request.get("Accept-Encoding"))
            || List.of("Authorization", "Cookie", "Range", "If-None-Match", "If-Modified-Since").stream()
                .anyMatch(request::containsKey)) {
          System.out.println("REJECTED_STYLE reason=headers");
          exchange.sendResponseHeaders(400, -1);
          return;
        }
        if (hold != null && second && !hold.allowResponse()) {
          exchange.sendResponseHeaders(503, -1);
          return;
        }
        byte[] body = tileRequest ? second ? secondTile : tile : style;
        exchange.getResponseHeaders().set("Content-Type", tileRequest ? "image/png" : "application/json");
        exchange.getResponseHeaders().set("Cache-Control", expire ? "max-age=1" : raster ? "max-age=300" : "no-store");
        exchange.sendResponseHeaders(200, body.length);
        exchange.getResponseBody().write(body);
        String resource = tileRequest ? "TILE path=" + path : "STYLE";
        System.out.println("SERVED_" + resource + " bytes=" + body.length);
        trace("response", path);
      } finally {
        trace("exchange-close-start", observedPath);
        exchange.close();
        trace("exchange-close-finish", observedPath);
      }
    });
    return server;
  }

  private static final class SecondTileHold {
    private final AtomicBoolean claimed = new AtomicBoolean();
    private final CountDownLatch decision = new CountDownLatch(1);
    private volatile long deadline;
    private volatile boolean released;

    boolean allowResponse() {
      if (released) return true;
      if (!claimed.compareAndSet(false, true)) {
        System.out.println("REJECTED_SECOND_TILE reason=already-held");
        return false;
      }
      deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
      System.out.println("HELD_SECOND_TILE path=/resource/tile/9_438_197");
      try {
        if (decision.await(20, TimeUnit.SECONDS) && released) return true;
      } catch (InterruptedException interrupted) {
        Thread.currentThread().interrupt();
      }
      System.out.println("UNRELEASED_SECOND_TILE");
      return false;
    }

    void readControl() {
      try {
        var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.US_ASCII));
        if ("release".equals(input.readLine()) && claimed.get() && deadline != 0
            && System.nanoTime() - deadline < 0) {
          released = true;
          System.out.println("RELEASED_SECOND_TILE");
        }
      } catch (IOException ignored) {
        // A closed or unreadable control pipe leaves the response withheld.
      } finally {
        decision.countDown();
      }
    }
  }

  private static void trace(String event, String path) {
    if (TRACE) {
      System.err.println("SERVER_TRACE epochMs=" + System.currentTimeMillis() + " event=" + event + " path=" + path);
    }
  }

  private static byte[] rasterStyle(int port, int minZoom, int maxZoom) {
    return ("{\"version\":8,\"center\":[0,0],\"zoom\":0,\"sources\":{\"fixture\":{\"type\":\"raster\","
        + "\"tiles\":[\"https://127.0.0.1:" + port + "/resource/tile/{z}_{x}_{y}\"],\"tileSize\":512,\"minzoom\":"
        + minZoom + ",\"maxzoom\":" + maxZoom + "}},"
        + "\"layers\":[{\"id\":\"fixture-background\",\"type\":\"background\",\"paint\":{\"background-color\":\"#177878\"}},"
        + "{\"id\":\"fixture-raster\",\"type\":\"raster\",\"source\":\"fixture\",\"paint\":{\"raster-fade-duration\":0}}]}")
        .getBytes(StandardCharsets.UTF_8);
  }

  private static byte[] rasterTile(Color color) throws Exception {
    BufferedImage image = new BufferedImage(512, 512, BufferedImage.TYPE_INT_RGB);
    var graphics = image.createGraphics();
    try {
      graphics.setColor(color);
      graphics.fillRect(0, 0, 512, 512);
    } finally {
      graphics.dispose();
    }
    ByteArrayOutputStream output = new ByteArrayOutputStream();
    if (!ImageIO.write(image, "png", output)) throw new IllegalStateException("PNG writer unavailable");
    return output.toByteArray();
  }
}
