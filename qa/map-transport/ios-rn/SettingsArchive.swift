import Foundation

// Only the dedicated settings app calls this, before SQLite or MapLibre opens.
// A partial move blocks ordinary launches until the same archive ID resumes it.
enum SettingsArchive {
  static func prepare(documents: URL, cache: URL, archiveID: String?) throws {
    let files = FileManager.default
    let archives = documents.appendingPathComponent("settings-archives", isDirectory: true)
    if files.fileExists(atPath: archives.path) {
      let entries = try files.contentsOfDirectory(atPath: archives.path)
      for entry in entries where entry.hasSuffix(".moving") {
        guard let archiveID, entry == archiveID + ".moving" else { throw CocoaError(.fileWriteFileExists) }
      }
    }
    guard let archiveID else { return }
    guard UUID(uuidString: archiveID)?.uuidString == archiveID else { throw CocoaError(.fileWriteInvalidFileName) }
    let destination = archives.appendingPathComponent(archiveID, isDirectory: true)
    let pending = archives.appendingPathComponent(archiveID + ".moving", isDirectory: true)
    guard !files.fileExists(atPath: destination.path) else { throw CocoaError(.fileWriteFileExists) }
    let names = ["SQLite", "fixture-ledgers", "visit-photos", "settings-launch.json",
                 "settings-loopback-port.txt", "settings-loopback-traffic.json",
                 "settings-native-dwell.json", "settings-photo-proof.json"]
    let sources = names.map { documents.appendingPathComponent($0) } + [cache]
    try files.createDirectory(at: pending, withIntermediateDirectories: true)
    for source in sources where files.fileExists(atPath: source.path) {
      try files.moveItem(at: source, to: pending.appendingPathComponent(source.lastPathComponent))
    }
    try files.moveItem(at: pending, to: destination)
  }
}
