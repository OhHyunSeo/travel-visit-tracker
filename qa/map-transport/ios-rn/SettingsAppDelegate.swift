internal import Expo
import React
import ReactAppDependencyProvider
import Security
import UIKit

@main
final class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  private var reactDelegate: TrialReactDelegate?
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
    #if TP_MAP_TRANSPORT_FIXTURE && targetEnvironment(simulator)
    let environment = ProcessInfo.processInfo.environment
    guard Bundle.main.bundleIdentifier == "app.trippainting.rnmapsettingsqa",
          let port = environment["TP_SETTINGS_PORT"].flatMap(UInt16.init), port >= 1024,
          let encoded = environment["TP_SETTINGS_CERT"], encoded.utf8.count <= 8192,
          let certificate = Data(base64Encoded: encoded),
          let anchor = SecCertificateCreateWithData(nil, certificate as CFData),
          let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    else { return false }
    let ledgers = documents.appendingPathComponent("fixture-ledgers", isDirectory: true)
    let launch = documents.appendingPathComponent("settings-launch.json")
    do {
      try FileManager.default.createDirectory(at: ledgers, withIntermediateDirectories: true)
      TripPaintingMapBootstrap.setOfflineMapRequestsBlocked(true)
      guard TripPaintingMapBootstrap.configure(), TripPaintingMapBootstrap.isCacheOnly(),
            TripPaintingMapProvisioning.configureFixtureStart(port: port, ledgerRoot: ledgers, tlsCertificate: anchor)
      else { return false }
      try JSONSerialization.data(withJSONObject: ["pid": ProcessInfo.processInfo.processIdentifier])
        .write(to: launch, options: .atomic)
      return true
    } catch {
      return false
    }
    #else
    return false
    #endif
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
    factory.startReactNative(withModuleName: delegate.reactNativeFactoryModuleName, in: window, launchOptions: nil)
  }
}

private final class TrialReactDelegate: ExpoReactNativeFactoryDelegate {
  override func bundleURL() -> URL? { Bundle.main.url(forResource: "main", withExtension: "jsbundle") }
  override func sourceURL(for bridge: RCTBridge) -> URL? { bundleURL() }
}
