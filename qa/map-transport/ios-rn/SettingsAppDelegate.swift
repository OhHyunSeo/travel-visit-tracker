internal import Expo
import React
import ReactAppDependencyProvider
import Security
import UIKit

@main
final class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  private var reactDelegate: TrialReactDelegate?
  private var embeddedFixture: SettingsEmbeddedFixture?
  var reactNativeFactory: RCTReactNativeFactory?
  var window: UIWindow?
  let reactNativeFactoryModuleName = "TPRNMapQA"

  override func application(_ application: UIApplication,
                            didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    if configureSettingsFixture() {
      let delegate = TrialReactDelegate()
      delegate.dependencyProvider = RCTAppDependencyProvider()
      reactDelegate = delegate
      reactNativeFactory = ExpoReactNativeFactory(delegate: delegate)
    }
    return super.application(application, didFinishLaunchingWithOptions: options)
  }

  private func configureSettingsFixture() -> Bool {
    #if TP_MAP_TRANSPORT_FIXTURE
    let environment = ProcessInfo.processInfo.environment
    let mode = environment["TP_SETTINGS_MODE"] ?? "mac-fixture"
    guard ["app.trippainting.rnmapsettingsqa", "app.trippainting.rnmapdevicesettingsqa"].contains(Bundle.main.bundleIdentifier ?? ""),
          let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    else { return false }
    let ledgers = documents.appendingPathComponent("fixture-ledgers", isDirectory: true)
    let launch = documents.appendingPathComponent("settings-launch.json")
    do {
      if Bundle.main.bundleIdentifier == "app.trippainting.rnmapdevicesettingsqa" {
        let archiveID = environment["TP_SETTINGS_ARCHIVE_ID"]
        guard archiveID == nil || mode == "embedded-online",
              let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        else { return false }
        let cache = support.appendingPathComponent("app.trippainting.rnmapdevicesettingsqa/.mapbox")
        try SettingsArchive.prepare(documents: documents, cache: cache, archiveID: archiveID)
      }
      try FileManager.default.createDirectory(at: ledgers, withIntermediateDirectories: true)
      TripPaintingMapBootstrap.setOfflineMapRequestsBlocked(true)
      guard TripPaintingMapBootstrap.configure(), TripPaintingMapBootstrap.isCacheOnly(),
            let (port, anchor) = try fixtureEndpoint(mode: mode, environment: environment, documents: documents),
            TripPaintingMapProvisioning.configureFixtureStart(port: port, ledgerRoot: ledgers, tlsCertificate: anchor)
      else { embeddedFixture?.stop(); return false }
      try JSONSerialization.data(withJSONObject: ["pid": ProcessInfo.processInfo.processIdentifier, "mode": mode,
                                                  "listening": embeddedFixture != nil])
        .write(to: launch, options: .atomic)
      return true
    } catch {
      embeddedFixture?.stop()
      return false
    }
    #else
    return false
    #endif
  }

  private func fixtureEndpoint(mode: String, environment: [String: String], documents: URL) throws -> (UInt16, SecCertificate)? {
    if mode == "mac-fixture" {
      #if targetEnvironment(simulator)
      guard let port = environment["TP_SETTINGS_PORT"].flatMap(UInt16.init), port >= 1024,
            let encoded = environment["TP_SETTINGS_CERT"], encoded.utf8.count <= 8192,
            let data = Data(base64Encoded: encoded), let certificate = SecCertificateCreateWithData(nil, data as CFData)
      else { return nil }
      return (port, certificate)
      #else
      return nil
      #endif
    }

    let bundle = Bundle.main
    guard let leaf = bundle.url(forResource: "SettingsFixture", withExtension: "der"),
          let certificate = SecCertificateCreateWithData(nil, try Data(contentsOf: leaf) as CFData) else { return nil }
    let portFile = documents.appendingPathComponent("settings-loopback-port.txt")
    if mode == "embedded-offline" {
      guard let port = UInt16(try String(contentsOf: portFile, encoding: .utf8)), port >= 1024 else { return nil }
      return (port, certificate)
    }
    guard mode == "embedded-online", let identity = bundle.url(forResource: "SettingsFixture", withExtension: "p12"),
          let resources = bundle.url(forResource: "SettingsFixtureResources", withExtension: "json") else { return nil }
    let server = try SettingsEmbeddedFixture(identity: identity, leaf: leaf, resources: resources,
      evidence: documents.appendingPathComponent("settings-loopback-traffic.json"))
    let port = try server.start()
    embeddedFixture = server
    try String(port).write(to: portFile, atomically: true, encoding: .utf8)
    return (port, certificate)
  }
}

@objc(TPRNQAScene)
final class TrialScene: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    guard let scene = scene as? UIWindowScene, window == nil else { return }
    let window = UIWindow(windowScene: scene)
    self.window = window
    guard let delegate = UIApplication.shared.delegate as? AppDelegate,
          let factory = delegate.reactNativeFactory else {
      let controller = UIViewController()
      let label = UILabel()
      label.text = "지도 설정 시험을 시작할 수 없습니다."
      label.textAlignment = .center
      controller.view = label
      window.rootViewController = controller
      window.makeKeyAndVisible()
      return
    }
    delegate.window = window
    if ProcessInfo.processInfo.environment["TP_SETTINGS_MODE"] == "embedded-offline" {
      UIApplication.shared.isIdleTimerDisabled = true
    }
    factory.startReactNative(withModuleName: delegate.reactNativeFactoryModuleName, in: window, launchOptions: nil)
  }
}

private final class TrialReactDelegate: ExpoReactNativeFactoryDelegate {
  override func bundleURL() -> URL? { Bundle.main.url(forResource: "main", withExtension: "jsbundle") }
  override func sourceURL(for bridge: RCTBridge) -> URL? { bundleURL() }
}
