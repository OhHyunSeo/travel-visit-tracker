import Foundation
import Network
import Security

/// A fixed, loopback-only HTTPS fixture for the isolated settings app.
final class SettingsEmbeddedFixture: @unchecked Sendable {
  private struct Asset: Decodable {
    let contentType: String
    let body: Data
  }

  private enum Failure: Error { case material, listener, evidence }
  private static let loopback = NWEndpoint.Host.ipv4(IPv4Address("127.0.0.1")!)
  private static let maximumHeaders = 8192
  private static let expectedHeaders: Set<String> = [
    "Host: tiles.openfreemap.org", "Accept-Encoding: identity", "Connection: close",
    "User-Agent: TripPaintingOfflineMaps (+https://github.com/OhHyunSeo/travel-visit-tracker)",
  ]

  let certificate: SecCertificate
  private let listener: NWListener
  private let queue = DispatchQueue(label: "TripPaintingSettingsEmbeddedFixture")
  private let assets: [String: Asset]
  private let evidence: URL
  // Mutated only on the listener queue after start.
  private var connections: [UUID: NWConnection] = [:]
  private var requested = Set<String>()
  private var completed: [String] = []
  private var rejections = 0

  init(identity: URL, leaf: URL, resources: URL, evidence: URL) throws {
    guard #available(iOS 18.5, macOS 15.5, *) else { throw Failure.material }
    let options = [kSecImportExportPassphrase as String: "local-fixture", kSecImportToMemoryOnly as String: true] as CFDictionary
    var imported: CFArray?
    guard SecPKCS12Import(try Self.smallFile(identity, limit: 8192) as CFData, options, &imported) == errSecSuccess,
          let values = (imported as? [[String: Any]])?.first,
          let value = values[kSecImportItemIdentity as String], CFGetTypeID(value as CFTypeRef) == SecIdentityGetTypeID(),
          let serverIdentity = sec_identity_create(value as! SecIdentity),
          let certificate = SecCertificateCreateWithData(nil, try Self.smallFile(leaf, limit: 8192) as CFData)
    else { throw Failure.material }

    let assets = try JSONDecoder().decode([String: Asset].self, from: Self.smallFile(resources, limit: 24 * 1024))
    let tiles = assets.filter { $0.value.contentType == "application/x-protobuf" }
    guard !tiles.isEmpty, assets.count == tiles.count + 4, tiles.keys.allSatisfy({ path in
      path.range(of: #"^/planet/[0-9]{8}_[0-9]{6}_pt/8/[0-9]{1,3}/[0-9]{1,3}\.pbf$"#,
                 options: .regularExpression) == (path.startIndex..<path.endIndex)
    }), assets.allSatisfy({ path, asset in
      path.range(of: #"^/[A-Za-z0-9/._@-]{1,143}$"#, options: .regularExpression) == (path.startIndex..<path.endIndex) &&
        ["application/x-protobuf", "image/png", "application/json"].contains(asset.contentType) &&
        !asset.body.isEmpty && asset.body.count <= 4096
    }) else { throw Failure.material }

    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_local_identity(tls.securityProtocolOptions, serverIdentity)
    sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
    sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, "http/1.1")
    let parameters = NWParameters(tls: tls, tcp: NWProtocolTCP.Options())
    parameters.requiredLocalEndpoint = .hostPort(host: Self.loopback, port: .any)
    listener = try NWListener(using: parameters)
    self.certificate = certificate
    self.assets = assets
    self.evidence = evidence
  }

  func start() throws -> UInt16 {
    guard saveEvidence() else { throw Failure.evidence }
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { state in
      switch state {
      case .ready, .failed, .cancelled: ready.signal()
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { connection.cancel(); return }
      self.accept(connection)
    }
    listener.start(queue: queue)
    guard ready.wait(timeout: .now() + .seconds(2)) == .success, let port = listener.port?.rawValue, port >= 1024 else {
      listener.cancel()
      throw Failure.listener
    }
    return port
  }

  func stop() {
    listener.cancel()
    queue.async { [weak self] in
      guard let self else { return }
      for connection in self.connections.values { connection.cancel() }
      self.connections.removeAll()
    }
  }

  private func accept(_ connection: NWConnection) {
    guard case .hostPort(let peer, _) = connection.endpoint, peer == Self.loopback, connections.count < 4 else {
      connection.cancel()
      return
    }
    let id = UUID()
    connections[id] = connection
    connection.stateUpdateHandler = { [weak self] state in
      guard let self else { return }
      switch state {
      case .ready:
        guard #available(iOS 18.5, macOS 15.5, *), let channel = self.connections[id],
              let metadata = channel.metadata(definition: NWProtocolTLS.definition) as? NWProtocolTLS.Metadata,
              let protocolName = sec_protocol_metadata_copy_negotiated_protocol(metadata.securityProtocolMetadata)
        else { self.reject(id); return }
        defer { free(UnsafeMutablePointer(mutating: protocolName)) }
        guard String(cString: protocolName) == "http/1.1" else { self.reject(id); return }
        self.receive(id, bytes: Data())
      case .failed, .cancelled: self.close(id)
      default: break
      }
    }
    connection.start(queue: queue)
    queue.asyncAfter(deadline: .now() + .seconds(5)) { [weak self] in self?.close(id) }
  }

  private func receive(_ id: UUID, bytes: Data) {
    guard let connection = connections[id] else { return }
    connection.receive(minimumIncompleteLength: 1, maximumLength: Self.maximumHeaders - bytes.count) {
      [weak self] fragment, _, finished, error in
      guard let self, self.connections[id] != nil else { return }
      guard error == nil, let fragment, !fragment.isEmpty else { self.reject(id); return }
      let request = bytes + fragment
      if let end = request.range(of: Data("\r\n\r\n".utf8)) {
        guard end.upperBound == request.endIndex else { self.reject(id); return }
        self.reply(id, headers: request[..<end.lowerBound])
      } else if !finished && request.count < Self.maximumHeaders {
        self.receive(id, bytes: request)
      } else {
        self.reject(id)
      }
    }
  }

  private func reply(_ id: UUID, headers: Data.SubSequence) {
    guard let connection = connections[id], let text = String(data: headers, encoding: .ascii) else { reject(id); return }
    let lines = text.components(separatedBy: "\r\n")
    let first = lines[0].split(separator: " ", omittingEmptySubsequences: false)
    guard first.count == 3, first[0] == "GET", first[2] == "HTTP/1.1", lines.count == 5,
          Set(lines.dropFirst()) == Self.expectedHeaders, let asset = assets[String(first[1])],
          requested.insert(String(first[1])).inserted
    else { reject(id); return }

    let path = String(first[1])
    let header = "HTTP/1.1 200 OK\r\nContent-Length: \(asset.body.count)\r\nContent-Type: \(asset.contentType)\r\n"
      + "Connection: close\r\nCache-Control: max-age=3600\r\n\r\n"
    connection.send(content: Data(header.utf8) + asset.body, contentContext: .finalMessage, isComplete: true,
                    completion: .contentProcessed { [weak self] error in
      guard let self else { return }
      if error != nil { self.reject(id); return }
      self.completed.append(path)
      if !self.saveEvidence() { self.stop() }
      self.close(id)
    })
  }

  private func reject(_ id: UUID) {
    rejections += 1
    if !saveEvidence() { stop() }
    close(id)
  }

  private func close(_ id: UUID) {
    connections.removeValue(forKey: id)?.cancel()
  }

  private func saveEvidence() -> Bool {
    do {
      try JSONSerialization.data(withJSONObject: ["requests": completed, "rejections": rejections])
        .write(to: evidence, options: .atomic)
      return true
    } catch { return false }
  }

  private static func smallFile(_ url: URL, limit: Int) throws -> Data {
    let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
    guard values.isRegularFile == true, let size = values.fileSize, size > 0, size <= limit else { throw Failure.material }
    return try Data(contentsOf: url)
  }
}
