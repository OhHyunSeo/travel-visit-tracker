import CoreLocation
import Foundation
import MapLibre
#if TP_MAP_TRANSPORT_FIXTURE
import Darwin
import Security
#endif

/// Reconciles a stored preparation with the SDK while the map remains strictly cache-only.
@objc(TripPaintingMapProvisioning)
public final class TripPaintingMapProvisioning: NSObject {
  private typealias ResultHandler = @Sendable ([String: String]) -> Void

  private struct PackContext: Codable {
    let migrationVersion: Int
    let id: String
    let metadata: String

    static let version = 1

    func archive() -> Data? {
      guard let json = try? JSONEncoder().encode(self), let string = String(data: json, encoding: .utf8)
      else { return nil }
      return try? NSKeyedArchiver.archivedData(withRootObject: string as NSString, requiringSecureCoding: true)
    }
  }

  private enum Match {
    case missing, prepared(String), busy, conflict, unavailable
  }

  private enum PackRoute {
    case legacy, alias
  }

  private enum StoredMatch {
    case missing, exact(MLNOfflinePack, String, PackRoute), conflict, unavailable
  }

  // The SDK invokes its addition callback on main, after publishing the pack in storage.packs.
  @MainActor private static var preparing = false
  @MainActor private static var removing = false
  @MainActor private static var removalNeedsFreshList = false

  @objc(prepareInactivePack:metadataJSON:completion:)
  public static func prepareInactivePack(_ styleJSON: String, metadataJSON: String,
                                         completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      prepare(styleJSON: styleJSON, metadataJSON: metadataJSON, completion: completion)
    }
  }

  @objc(inspectUnboundPreparation:metadataJSON:completion:)
  public static func inspectUnboundPreparation(_ styleJSON: String, metadataJSON: String,
                                              completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      #if TP_MAP_TRANSPORT_FIXTURE
      guard !preparing, !removing else { return completion(["kind": "busy"]) }
      guard !removalNeedsFreshList else { return completion(["kind": "reload-required"]) }
      guard fixtureConfiguration.current != nil, TripPaintingMapBootstrap.isCacheOnly(),
            let route = TripPaintingMapOperationRoute(styleJSON: styleJSON, metadataJSON: metadataJSON),
            let packs = MLNOfflineStorage.shared.packs
      else { return completion(["kind": "unavailable"]) }
      switch storedMatch(packs, route: route, metadataJSON: metadataJSON, permitsLegacy: true) {
      case .missing: completion(["kind": "absent", "operationId": route.scope.operationId])
      case .exact, .conflict: completion(["kind": "conflict"])
      case .unavailable: completion(["kind": "unavailable"])
      }
      #else
      completion(["kind": "unavailable"])
      #endif
    }
  }

  @objc(resolveCompletedPackStyle:styleJSON:metadataJSON:completion:)
  public static func resolveCompletedPackStyle(_ packId: String, styleJSON: String, metadataJSON: String,
                                              completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      completion(completedStyle(packId: packId, styleJSON: styleJSON, metadataJSON: metadataJSON))
    }
  }

  @objc public static func canStartPreparedPack() -> Bool {
    #if TP_MAP_TRANSPORT_FIXTURE
    return fixtureConfiguration.current != nil
    #else
    return false
    #endif
  }

  @objc(startPreparedPack:styleJSON:metadataJSON:completion:)
  public static func startPreparedPack(_ packId: String, styleJSON: String, metadataJSON: String,
                                      completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      #if TP_MAP_TRANSPORT_FIXTURE
      startFixture(packId: packId, styleJSON: styleJSON, metadataJSON: metadataJSON, completion: completion)
      #else
      completion(["kind": "unavailable"])
      #endif
    }
  }

  /// The fixture result confirms transport retirement. Read SDK state separately after suspension.
  @objc(stopPreparedPack:completion:)
  public static func stopPreparedPack(_ packId: String,
                                     completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      #if TP_MAP_TRANSPORT_FIXTURE
      guard let lease = fixtureLease, lease.packId == packId else { return completion(["kind": "unavailable"]) }
      guard lease.phase != .retiring else { return completion(["kind": "busy"]) }
      retireFixture(lease) { completion(["kind": "stopped", "packId": packId]) }
      #else
      completion(["kind": "unavailable"])
      #endif
    }
  }

  @objc(storageFullForPack:completion:)
  public static func storageFullForPack(_ packId: String, completion: @escaping @Sendable (Bool) -> Void) {
    DispatchQueue.main.async {
      #if TP_MAP_TRANSPORT_FIXTURE
      completion(fixtureStorageFullPackId == packId)
      #else
      completion(false)
      #endif
    }
  }

  @objc(removeStoredPack:styleJSON:metadataJSON:completion:)
  public static func removeStoredPack(_ packId: String, styleJSON: String, metadataJSON: String,
                                      completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      #if TP_MAP_TRANSPORT_FIXTURE
      removeFixturePack(packId: packId, styleJSON: styleJSON, metadataJSON: metadataJSON, completion: completion)
      #else
      completion(["kind": "unavailable"])
      #endif
    }
  }

  #if TP_MAP_TRANSPORT_FIXTURE
  private struct FixtureConfiguration: Sendable {
    let destination: TripPaintingMapHTTPExchange.Destination
    let ledgerRoot: URL
  }

  private final class FixtureConfigurationStore: @unchecked Sendable {
    private let lock = NSLock()
    private var configuration: FixtureConfiguration?

    var current: FixtureConfiguration? {
      lock.withLock { configuration }
    }

    func setOnce(_ value: FixtureConfiguration) -> Bool {
      lock.withLock {
        guard configuration == nil else { return false }
        configuration = value
        return true
      }
    }
  }

  @MainActor private final class FixtureLease {
    enum Phase: Equatable { case registering, running, retiring }

    let token: UUID
    let packId: String
    let pack: MLNOfflinePack
    let adapter: TripPaintingMapQueuedResource
    var phase: Phase = .registering
    var observations: [any NSObjectProtocol] = []

    init(token: UUID, packId: String, pack: MLNOfflinePack, adapter: TripPaintingMapQueuedResource) {
      self.token = token
      self.packId = packId
      self.pack = pack
      self.adapter = adapter
    }
  }

  private static let fixtureConfiguration = FixtureConfigurationStore()
  @MainActor private static var fixtureLease: FixtureLease?
  @MainActor private static var fixtureStorageFullPackId: String?

  /// Installed only by the isolated native fixture, before its first explicit action.
  @MainActor static func configureFixtureStart(port: UInt16, ledgerRoot: URL,
                                               tlsCertificate: SecCertificate? = nil) -> Bool {
    guard port >= 1024, ledgerRoot.isFileURL, !ledgerRoot.path.utf8.contains(0) else { return false }
    let root = ledgerRoot.resolvingSymlinksInPath().standardizedFileURL
    guard isDirectory(root) else { return false }
    let destination = tlsCertificate.map { TripPaintingMapHTTPExchange.Destination.loopbackTLSFixture(port, $0) }
      ?? .loopbackFixture(port)
    return fixtureConfiguration.setOnce(FixtureConfiguration(destination: destination, ledgerRoot: root))
  }

  @MainActor private static func startFixture(packId: String, styleJSON: String, metadataJSON: String,
                                              completion: @escaping ResultHandler) {
    guard !preparing, !removing, fixtureLease == nil else { return completion(["kind": "busy"]) }
    guard !removalNeedsFreshList, let configuration = fixtureConfiguration.current, isCanonicalPackId(packId),
          TripPaintingMapBootstrap.isCacheOnly(),
          let route = TripPaintingMapOperationRoute(styleJSON: styleJSON, metadataJSON: metadataJSON),
          let packs = MLNOfflineStorage.shared.packs
    else { return completion(["kind": "unavailable"]) }

    let pack: MLNOfflinePack
    switch storedMatch(packs, route: route, metadataJSON: metadataJSON, boundId: packId) {
    case .exact(let stored, _, .alias): pack = stored
    case .conflict: return completion(["kind": "conflict"])
    case .missing, .unavailable, .exact: return completion(["kind": "unavailable"])
    }
    guard pack.state != .active else { return completion(["kind": "busy"]) }
    guard pack.state == .inactive else { return completion(["kind": "unavailable"]) }

    let budget: TripPaintingMapRequestBudget
    do {
      budget = try TripPaintingMapRequestBudget.openOperation(scope: route.scope, root: configuration.ledgerRoot)
    } catch TripPaintingMapRequestBudget.OpeningFailure.storageFull {
      return completion(["kind": "storage-full", "packId": packId])
    } catch {
      return completion(["kind": "unavailable"])
    }
    let queue = DispatchQueue(label: "TripPaintingMapFixtureDownload")
    let token = UUID()
    guard let requests = TripPaintingMapRequestQueue(budget: budget,
                                                     destination: configuration.destination,
                                                     queue: queue, timeout: 30, onStorageFull: {
      DispatchQueue.main.async {
        guard let lease = fixtureLease, lease.token == token, lease.phase == .running else { return }
        fixtureStorageFullPackId = lease.packId
        retireFixture(lease)
      }
    })
    else { return completion(["kind": "unavailable"]) }
    let adapter = TripPaintingMapQueuedResource(route: route, requests: requests, queue: queue, maximumBodyBytes: 4096)
    let lease = FixtureLease(token: token, packId: packId, pack: pack, adapter: adapter)
    fixtureLease = lease
    queue.async {
      let registered = OfflineMapRequestGuard.policy.registerActiveOperation(adapter) == route.styleURL
      DispatchQueue.main.async {
        finishFixtureStart(lease, registered: registered, metadataJSON: metadataJSON, completion: completion)
      }
    }
  }

  @MainActor private static func finishFixtureStart(_ lease: FixtureLease, registered: Bool, metadataJSON: String,
                                                    completion: @escaping ResultHandler) {
    guard fixtureLease === lease, lease.phase == .registering else { return completion(["kind": "unavailable"]) }
    let route = lease.adapter.route
    guard registered, OfflineMapRequestGuard.policy.isActive(lease.adapter),
          let packs = MLNOfflineStorage.shared.packs,
          case .exact(let pack, _, .alias) = storedMatch(packs, route: route, metadataJSON: metadataJSON,
                                                         boundId: lease.packId),
          pack === lease.pack, pack.state == .inactive
    else {
      retireFixture(lease) { completion(["kind": "unavailable"]) }
      return
    }

    lease.phase = .running
    if fixtureStorageFullPackId == lease.packId { fixtureStorageFullPackId = nil }
    let center = NotificationCenter.default
    lease.observations = [
      center.addObserver(forName: .MLNOfflinePackProgressChanged, object: pack, queue: .main) { [weak lease] _ in
        MainActor.assumeIsolated {
          guard let lease, fixtureLease === lease, lease.phase == .running else { return }
          if lease.pack.state == .complete || lease.pack.state == .invalid { retireFixture(lease) }
        }
      },
      center.addObserver(forName: .MLNOfflinePackError, object: pack, queue: .main) { [weak lease] _ in
        MainActor.assumeIsolated {
          guard let lease, fixtureLease === lease, lease.phase == .running else { return }
          retireFixture(lease)
        }
      },
    ]
    pack.resume()
    completion(["kind": "started", "packId": lease.packId])
  }

  @MainActor private static func retireFixture(_ lease: FixtureLease, completion: (@Sendable () -> Void)? = nil) {
    guard fixtureLease === lease, lease.phase != .retiring else { return }
    let wasRunning = lease.phase == .running
    lease.phase = .retiring
    for observation in lease.observations { NotificationCenter.default.removeObserver(observation) }
    lease.observations.removeAll()
    if wasRunning, lease.pack.state != .complete, lease.pack.state != .invalid { lease.pack.suspend() }
    let adapter = lease.adapter
    let token = lease.token
    let drained: @Sendable () -> Void = {
      DispatchQueue.main.async {
        guard fixtureLease?.token == token else { return }
        fixtureLease = nil
        completion?()
      }
    }
    adapter.queue.async {
      if !OfflineMapRequestGuard.policy.unregisterActiveOperation(adapter, onDrained: drained) {
        adapter.close(notifyingWith: URLError(.cancelled), onDrained: drained)
      }
    }
  }

  @MainActor private static func removeFixturePack(packId: String, styleJSON: String, metadataJSON: String,
                                                   completion: @escaping ResultHandler) {
    guard !preparing, !removing, fixtureLease == nil else { return completion(["kind": "busy"]) }
    guard !removalNeedsFreshList else { return completion(["kind": "reload-required"]) }
    let unavailable = ["kind": "unavailable"]
    guard fixtureConfiguration.current != nil, isCanonicalPackId(packId),
          TripPaintingMapBootstrap.isCacheOnly(),
          let route = TripPaintingMapOperationRoute(styleJSON: styleJSON, metadataJSON: metadataJSON)
    else { return completion(unavailable) }
    let storage = MLNOfflineStorage.shared
    guard let packs = storage.packs else { return completion(unavailable) }
    let pack: MLNOfflinePack
    switch storedMatch(packs, route: route, metadataJSON: metadataJSON, boundId: packId, permitsLegacy: true) {
    case .exact(let stored, _, _): pack = stored
    case .missing:
      if fixtureStorageFullPackId == packId { fixtureStorageFullPackId = nil }
      return completion(["kind": "missing", "packId": packId])
    case .conflict: return completion(["kind": "conflict"])
    case .unavailable: return completion(unavailable)
    }
    if pack.state == .active { return completion(["kind": "busy"]) }
    guard pack.state == .inactive || pack.state == .complete else { return completion(unavailable) }

    removing = true
    storage.removePack(pack) { error in
      let removed = error == nil
      MainActor.assumeIsolated {
        removing = false
        // MapLibre removes the pack from its in-memory list before its database reports success.
        // After an error, an empty list cannot acknowledge deletion until the SDK reopens its database.
        guard removed else {
          removalNeedsFreshList = true
          return completion(["kind": "reload-required"])
        }
        // The SDK invalidates the old pack immediately; only inspect its fresh list.
        guard let current = MLNOfflineStorage.shared.packs,
              case .missing = storedMatch(current, route: route, metadataJSON: metadataJSON,
                                          boundId: packId, permitsLegacy: true)
        else { return completion(unavailable) }
        if fixtureStorageFullPackId == packId { fixtureStorageFullPackId = nil }
        completion(["kind": "removed", "packId": packId])
      }
    }
  }

  private static func isDirectory(_ path: URL) -> Bool {
    var info = stat()
    return lstat(path.path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
  }
  #endif

  @MainActor private static func completedStyle(packId: String, styleJSON: String,
                                                metadataJSON: String) -> [String: String] {
    let unavailable = ["kind": "unavailable"]
    guard isCanonicalPackId(packId),
          let route = TripPaintingMapOperationRoute(styleJSON: styleJSON, metadataJSON: metadataJSON),
          TripPaintingMapBootstrap.canReadCompletedOperation(route.scope.operationId),
          let packs = MLNOfflineStorage.shared.packs,
          case .exact(let pack, _, let packRoute) = storedMatch(packs, route: route, metadataJSON: metadataJSON,
                                                                boundId: packId, permitsLegacy: true),
          pack.state == .complete
    else { return unavailable }
    let progress = pack.progress
    let expected = progress.maximumResourcesExpected
    guard expected > 0, expected != UInt64.max, progress.countOfResourcesCompleted >= expected,
          progress.countOfTilesCompleted > 0,
          progress.countOfTilesCompleted <= progress.countOfResourcesCompleted,
          TripPaintingMapBootstrap.canReadCompletedOperation(route.scope.operationId)
    else { return unavailable }
    switch packRoute {
    case .legacy: return ["kind": "legacy"]
    case .alias:
      guard route.styleBytes.count <= 128 * 1024, let style = String(data: route.styleBytes, encoding: .utf8)
      else { return unavailable }
      return ["kind": "alias", "styleJSON": style]
    }
  }

  @MainActor private static func prepare(styleJSON: String, metadataJSON: String,
                                         completion: @escaping ResultHandler) {
    guard !preparing, !removing else { return completion(["kind": "busy"]) }
    guard !removalNeedsFreshList else { return completion(["kind": "unavailable"]) }
    guard TripPaintingMapBootstrap.isCacheOnly(),
          let route = TripPaintingMapOperationRoute(styleJSON: styleJSON, metadataJSON: metadataJSON)
    else { return completion(["kind": "unavailable"]) }
    let storage = MLNOfflineStorage.shared
    guard let packs = storage.packs else { return completion(["kind": "unavailable"]) }
    switch match(packs, route: route, metadataJSON: metadataJSON) {
    case .prepared(let id): return completion(["kind": "prepared", "packId": id])
    case .busy: return completion(["kind": "busy"])
    case .conflict: return completion(["kind": "conflict"])
    case .unavailable: return completion(["kind": "unavailable"])
    case .missing: break
    }

    let context = PackContext(migrationVersion: PackContext.version, id: UUID().uuidString.lowercased(),
                              metadata: metadataJSON)
    guard let archive = context.archive() else { return completion(["kind": "unavailable"]) }
    let bounds = route.scope.bounds
    let region = MLNTilePyramidOfflineRegion(
      styleURL: route.styleURL,
      bounds: MLNCoordinateBounds(sw: CLLocationCoordinate2D(latitude: bounds[1], longitude: bounds[0]),
                                 ne: CLLocationCoordinate2D(latitude: bounds[3], longitude: bounds[2])),
      fromZoomLevel: Double(route.scope.minZoom), toZoomLevel: Double(route.scope.maxZoom)
    )

    preparing = true
    storage.addPack(for: region, withContext: archive) { pack, error in
      let added = error == nil && pack != nil
      MainActor.assumeIsolated {
        preparing = false
        guard added, TripPaintingMapBootstrap.isCacheOnly(), let packs = MLNOfflineStorage.shared.packs
        else { return completion(["kind": "unavailable"]) }
        switch match(packs, route: route, metadataJSON: metadataJSON) {
        case .prepared(let id) where id == context.id:
          completion(["kind": "prepared", "packId": id])
        case .busy: completion(["kind": "busy"])
        case .conflict, .prepared: completion(["kind": "conflict"])
        case .missing, .unavailable: completion(["kind": "unavailable"])
        }
      }
    }
  }

  @MainActor private static func match(_ packs: [MLNOfflinePack], route: TripPaintingMapOperationRoute,
                                      metadataJSON: String) -> Match {
    switch storedMatch(packs, route: route, metadataJSON: metadataJSON) {
    case .missing: return .missing
    case .conflict: return .conflict
    case .unavailable: return .unavailable
    case .exact(let pack, let id, _):
      switch pack.state {
      case .inactive: return .prepared(id)
      case .active: return .busy
      case .unknown:
        pack.requestProgress()
        return .unavailable
      case .complete: return .conflict
      case .invalid: return .unavailable
      @unknown default: return .unavailable
      }
    }
  }

  @MainActor private static func storedMatch(_ packs: [MLNOfflinePack], route: TripPaintingMapOperationRoute,
                                             metadataJSON: String, boundId: String? = nil,
                                             permitsLegacy: Bool = false) -> StoredMatch {
    let operationId = route.scope.operationId
    let styleOrigin = "https://\(TripPaintingMapOperationRoute.host)"
    let aliasPrefix = "\(styleOrigin)/v2/\(operationId)/"
    let legacyPrefix = "\(styleOrigin)/v1/\(operationId)/"
    var ids: [String: Int] = [:]
    var matched: (pack: MLNOfflinePack, id: String, route: PackRoute)?
    for pack in packs {
      guard pack.state != .invalid else { return .unavailable }
      let region = pack.region
      let styleURL = region.styleURL.absoluteString
      let data = pack.context
      let archived = readArchivedContext(data)
      let storedId = archived?.fields["id"] as? String
      if let storedId { ids[storedId, default: 0] += 1 }
      let nested = (archived?.fields["metadata"] as? String).flatMap(readMetadataObject)
      let raw = archived == nil && data.count <= 20_000
        ? (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] : nil
      let claimsOperation = (nested?["operationId"] as? String) == operationId
        || (archived?.fields["operationId"] as? String) == operationId
        || (raw?["operationId"] as? String) == operationId
      let styleClaimsOperation = styleURL.hasPrefix(aliasPrefix)
        || (permitsLegacy && styleURL.hasPrefix(legacyPrefix))
      let claimsBoundId = boundId != nil && boundId == storedId
      guard claimsOperation || styleClaimsOperation || claimsBoundId else { continue }

      guard matched == nil, pack.regionId != nil, let archived,
            Set(archived.fields.keys) == ["migrationVersion", "id", "metadata"],
            let context = try? JSONDecoder().decode(PackContext.self, from: archived.data),
            context.migrationVersion == PackContext.version, isCanonicalPackId(context.id),
            boundId == nil || context.id == boundId,
            context.metadata.utf8.elementsEqual(metadataJSON.utf8),
            let pyramid = region as? MLNTilePyramidOfflineRegion, matchesGeometry(pyramid, scope: route.scope)
      else { return .conflict }

      let packRoute: PackRoute
      if styleURL == route.styleURL.absoluteString {
        packRoute = .alias
      } else if permitsLegacy && styleURL == "\(legacyPrefix)\(route.scope.localStyleSha256).json" {
        packRoute = .legacy
      } else {
        return .conflict
      }
      matched = (pack, context.id, packRoute)
    }

    guard let matched else { return .missing }
    guard ids[matched.id] == 1 else { return .conflict }
    return .exact(matched.pack, matched.id, matched.route)
  }

  private static func readArchivedContext(_ data: Data) -> (data: Data, fields: [String: Any])? {
    guard data.count <= 256 * 1024,
          let text = (try? NSKeyedUnarchiver.unarchivedObject(ofClass: NSString.self, from: data)) as String?,
          let fields = readMetadataObject(text)
    else { return nil }
    return (Data(text.utf8), fields)
  }

  private static func readMetadataObject(_ text: String) -> [String: Any]? {
    guard text.utf8.count <= 128 * 1024 else { return nil }
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
  }

  private static func isCanonicalPackId(_ id: String) -> Bool {
    let pattern = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"
    return id.range(of: pattern, options: .regularExpression) == id.startIndex..<id.endIndex
  }

  private static func matchesGeometry(_ region: MLNTilePyramidOfflineRegion, scope: TripPaintingMapRequestScope) -> Bool {
    let bounds = region.bounds
    let actual = [bounds.sw.longitude, bounds.sw.latitude, bounds.ne.longitude, bounds.ne.latitude]
    // Apply the same SDK coordinate round-trip tolerance as backgroundMapPack.ts.
    return region.minimumZoomLevel == Double(scope.minZoom)
      && region.maximumZoomLevel == Double(scope.maxZoom)
      && actual[0] < actual[2] && actual[1] < actual[3]
      && zip(actual, scope.bounds).allSatisfy { value, expected in
        abs(value - expected) <= 2 * Double.ulpOfOne * max(1, abs(expected))
      }
  }
}
