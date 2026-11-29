import CoreLocation
import Foundation
import MapLibre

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

  @objc(prepareInactivePack:metadataJSON:completion:)
  public static func prepareInactivePack(_ styleJSON: String, metadataJSON: String,
                                         completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      prepare(styleJSON: styleJSON, metadataJSON: metadataJSON, completion: completion)
    }
  }

  @objc(resolveCompletedPackStyle:styleJSON:metadataJSON:completion:)
  public static func resolveCompletedPackStyle(_ packId: String, styleJSON: String, metadataJSON: String,
                                              completion: @escaping @Sendable ([String: String]) -> Void) {
    DispatchQueue.main.async {
      completion(completedStyle(packId: packId, styleJSON: styleJSON, metadataJSON: metadataJSON))
    }
  }

  @MainActor private static func completedStyle(packId: String, styleJSON: String,
                                                metadataJSON: String) -> [String: String] {
    let unavailable = ["kind": "unavailable"]
    guard isCanonicalPackId(packId), TripPaintingMapBootstrap.isCacheOnly(),
          let route = TripPaintingMapOperationRoute(styleJSON: styleJSON, metadataJSON: metadataJSON),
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
          TripPaintingMapBootstrap.isCacheOnly()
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
    guard !preparing else { return completion(["kind": "busy"]) }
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
