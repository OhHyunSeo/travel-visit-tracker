import Darwin
import Foundation
import SQLite3

/// One download's limits. A caller may dispatch only one bounded exchange after each granted reservation.
final class TripPaintingMapRequestBudget: @unchecked Sendable {
  enum Opening {
    case newOperation, resumeOperation
  }

  enum OpeningFailure: Error {
    case storageFull, unavailable

    fileprivate init(fileError: Int32) {
      self = fileError == ENOSPC || fileError == EDQUOT ? .storageFull : .unavailable
    }

    fileprivate init(sqliteError: Int32) {
      self = sqliteError == SQLITE_FULL ? .storageFull : .unavailable
    }
  }

  struct Permit {
    fileprivate let id: UUID
    let url: URL
    let maximumBodyBytes: Int
    let kind: TripPaintingMapRequestScope.ResourceKind
  }

  struct ExchangeClaim {
    fileprivate let id: UUID
  }

  enum Decision {
    case reserved(Permit)
    case outsideScope, invalidReservation, busy, exhausted, storageFull, unavailable
  }

  private struct Charges {
    let tileAttempts: Int
    let reservedBytes: Int
  }

  private enum Activity { case reserved, dispatched }
  private enum ReservationWrite { case recorded, storageFull, unavailable }

  let scope: TripPaintingMapRequestScope
  private let identity: String
  private let database: BudgetDatabase
  private let lock = NSLock()
  private var active: [UUID: Activity] = [:]
  private var charges: Charges?

  #if TP_MAP_TRANSPORT_FIXTURE
  private enum FixtureWrite { case creation, reservation }

  private final class FixtureWriteLimit: @unchecked Sendable {
    private let lock = NSLock()
    private var armed: FixtureWrite?

    func arm(_ write: FixtureWrite) { lock.withLock { armed = write } }

    func consume(_ write: FixtureWrite) -> Bool {
      lock.withLock {
        guard armed == write else { return false }
        armed = nil
        return true
      }
    }
  }

  private static let fixtureWriteLimit = FixtureWriteLimit()

  static func limitNextNewLedgerToOnePageForFixture() { fixtureWriteLimit.arm(.creation) }
  static func limitNextReservationForFixture() { fixtureWriteLimit.arm(.reservation) }
  #endif

  convenience init?(scope: TripPaintingMapRequestScope, directory: URL, opening: Opening) {
    guard let ledger = try? Self.openLedger(scope: scope, directory: directory, opening: opening) else { return nil }
    self.init(scope: scope, identity: ledger.identity, database: ledger.database, charges: ledger.charges)
  }

  private init(scope: TripPaintingMapRequestScope, identity: String, database: BudgetDatabase, charges: Charges) {
    self.scope = scope
    self.identity = identity
    self.database = database
    self.charges = charges
  }

  /// Publish the complete ledger directory atomically. An existing directory is always a resume.
  static func openOperation(scope: TripPaintingMapRequestScope, root: URL) throws -> TripPaintingMapRequestBudget {
    guard root.isFileURL, !root.path.utf8.contains(0) else { throw OpeningFailure.unavailable }
    let directory = root.appendingPathComponent(scope.operationId, isDirectory: true)
    var info = stat()
    if lstat(directory.path, &info) == 0 {
      return try resume(scope: scope, directory: directory)
    }
    guard errno == ENOENT else { throw OpeningFailure(fileError: errno) }

    let staging = root.appendingPathComponent(".preparing-\(UUID().uuidString)", isDirectory: true)
    guard mkdir(staging.path, S_IRWXU) == 0 else { throw OpeningFailure(fileError: errno) }
    var published = false
    defer { if !published { try? FileManager.default.removeItem(at: staging) } }

    // Release SQLite and the lock before moving the directory so later journals use the final path.
    try prepareStagingLedger(scope: scope, directory: staging)
    if renamex_np(staging.path, directory.path, UInt32(RENAME_EXCL)) == 0 {
      published = true
    } else if errno != EEXIST {
      throw OpeningFailure(fileError: errno)
    }
    return try resume(scope: scope, directory: directory)
  }

  private static func prepareStagingLedger(scope: TripPaintingMapRequestScope, directory: URL) throws {
    _ = try openLedger(scope: scope, directory: directory, opening: .newOperation)
  }

  private static func resume(scope: TripPaintingMapRequestScope, directory: URL) throws -> TripPaintingMapRequestBudget {
    var info = stat()
    guard lstat(directory.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR
    else { throw OpeningFailure.unavailable }
    let ledger = try openLedger(scope: scope, directory: directory, opening: .resumeOperation)
    return TripPaintingMapRequestBudget(scope: scope, identity: ledger.identity, database: ledger.database,
                                        charges: ledger.charges)
  }

  private static func openLedger(scope: TripPaintingMapRequestScope, directory: URL, opening: Opening)
    throws -> (identity: String, database: BudgetDatabase, charges: Charges) {
    guard let identity = scope.identityHash() else { throw OpeningFailure.unavailable }
    let database = try BudgetDatabase.open(directory, opening: opening)
    if opening == .newOperation { try database.prepare(identity) }
    guard let charges = database.read(identity: identity, limits: scope.limits) else { throw OpeningFailure.unavailable }
    return (identity, database, charges)
  }

  func reserve(_ request: URLRequest, maximumBodyBytes: Int) -> Decision {
    guard let url = request.url, let method = request.httpMethod,
          request.httpBody == nil, request.httpBodyStream == nil,
          let kind = scope.resourceKind(for: url.absoluteString, method: method)
    else { return .outsideScope }
    guard maximumBodyBytes > 0, maximumBodyBytes <= scope.limits.maxBodyBytes else { return .invalidReservation }

    lock.lock()
    defer { lock.unlock() }
    guard let previous = charges else { return .unavailable }
    guard active.count < scope.limits.maxConcurrentRequests else { return .busy }
    let countsAsTile = kind == .vectorTile || kind == .rasterTile
    let tileAttempts = previous.tileAttempts + (countsAsTile ? 1 : 0)
    guard tileAttempts <= scope.limits.maxTileAttempts,
          maximumBodyBytes <= scope.limits.maxBodyBytes - previous.reservedBytes
    else { return .exhausted }

    let next = Charges(tileAttempts: tileAttempts, reservedBytes: previous.reservedBytes + maximumBodyBytes)
    let write = database.record(next, replacing: previous, identity: identity)
    guard write == .recorded else {
      // A failed ledger write can leave the charge uncertain. Refuse every later exchange in this instance.
      charges = nil
      return write == .storageFull ? .storageFull : .unavailable
    }
    charges = next
    let permit = Permit(id: UUID(), url: url, maximumBodyBytes: maximumBodyBytes, kind: kind)
    active[permit.id] = .reserved
    return .reserved(permit)
  }

  func claimForExchange(_ permit: Permit) -> ExchangeClaim? {
    lock.lock()
    defer { lock.unlock() }
    guard charges != nil, active[permit.id] == .reserved else { return nil }
    active[permit.id] = .dispatched
    return ExchangeClaim(id: permit.id)
  }

  /// Abandon a reservation that has never started an exchange.
  func finish(_ permit: Permit) {
    lock.lock()
    defer { lock.unlock() }
    if active[permit.id] == .reserved { active.removeValue(forKey: permit.id) }
  }

  /// Only the connection owner can return the slot after terminal completion.
  func finish(_ claim: ExchangeClaim) {
    lock.lock()
    defer { lock.unlock() }
    if active[claim.id] == .dispatched { active.removeValue(forKey: claim.id) }
  }

  private final class BudgetDatabase {
    private let db: OpaquePointer
    private let fileLock: Int32

    private init(db: OpaquePointer, fileLock: Int32) {
      self.db = db
      self.fileLock = fileLock
    }

    deinit {
      sqlite3_close(db)
      close(fileLock)
    }

    static func open(_ directory: URL, opening: Opening) throws -> BudgetDatabase {
      guard directory.isFileURL, !directory.path.utf8.contains(0),
            let canonicalDirectory = realpath(directory.path, nil)
      else { throw OpeningFailure.unavailable }
      defer { free(canonicalDirectory) }
      let root = URL(fileURLWithPath: String(cString: canonicalDirectory), isDirectory: true)
      let ledger = root.appendingPathComponent("request-budget-v1.sqlite", isDirectory: false)
      let lockPath = root.appendingPathComponent("request-budget-v1.lock", isDirectory: false).path
      let flags = O_RDWR | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK
      let fd = openPrivateFile(lockPath, flags | (opening == .newOperation ? O_CREAT : 0))
      guard fd >= 0 else { throw OpeningFailure(fileError: errno) }
      var handle: OpaquePointer?
      var succeeded = false
      defer {
        if !succeeded {
          if let handle { sqlite3_close(handle) }
          close(fd)
        }
      }
      var info = stat()
      guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
            flock(fd, LOCK_EX | LOCK_NB) == 0
      else { throw OpeningFailure.unavailable }

      if opening == .newOperation {
        // Claim a new empty file exclusively. An existing, even damaged ledger is never reset.
        let created = openPrivateFile(ledger.path, flags | O_CREAT | O_EXCL)
        guard created >= 0 else { throw OpeningFailure(fileError: errno) }
        guard close(created) == 0 else { throw OpeningFailure(fileError: errno) }
      }
      guard lstat(ledger.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1
      else { throw OpeningFailure.unavailable }
      let opened = sqlite3_open_v2(ledger.path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, nil)
      guard opened == SQLITE_OK, let db = handle else { throw OpeningFailure(sqliteError: opened) }
      let configured = sqlite3_exec(db, "PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF", nil, nil, nil)
      guard configured == SQLITE_OK else { throw OpeningFailure(sqliteError: configured) }

      succeeded = true
      return BudgetDatabase(db: db, fileLock: fd)
    }

    private static func openPrivateFile(_ path: String, _ flags: Int32) -> Int32 {
      Darwin.open(path, flags, mode_t(S_IRUSR | S_IWUSR))
    }

    func prepare(_ identity: String) throws {
      #if TP_MAP_TRANSPORT_FIXTURE
      if fixtureWriteLimit.consume(.creation) {
        let limit = sqlite3_exec(db, "PRAGMA max_page_count=1", nil, nil, nil)
        guard limit == SQLITE_OK else { throw OpeningFailure(sqliteError: limit) }
      }
      #endif
      // The identity is a lowercase SHA-256 from the validated scope encoder.
      let result = sqlite3_exec(db, """
        BEGIN IMMEDIATE;
        CREATE TABLE request_budget (
          slot INTEGER PRIMARY KEY CHECK (slot=1), scope_hash TEXT NOT NULL,
          tile_attempts INTEGER NOT NULL CHECK (tile_attempts >= 0),
          reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= tile_attempts)
        );
        INSERT INTO request_budget VALUES (1, '\(identity)', 0, 0);
        COMMIT;
        """, nil, nil, nil)
      guard result == SQLITE_OK else { throw OpeningFailure(sqliteError: result) }
    }

    func read(identity: String, limits: TripPaintingMapRequestScope.Limits) -> Charges? {
      var statement: OpaquePointer?
      defer { sqlite3_finalize(statement) }
      guard sqlite3_prepare_v2(db, "SELECT scope_hash, tile_attempts, reserved_bytes FROM request_budget WHERE slot=1",
                              -1, &statement, nil) == SQLITE_OK, sqlite3_step(statement) == SQLITE_ROW,
            sqlite3_column_type(statement, 0) == SQLITE_TEXT, let storedIdentity = sqlite3_column_text(statement, 0),
            sqlite3_column_bytes(statement, 0) == 64, String(cString: storedIdentity) == identity,
            sqlite3_column_type(statement, 1) == SQLITE_INTEGER, sqlite3_column_type(statement, 2) == SQLITE_INTEGER
      else { return nil }
      let tiles = Int(sqlite3_column_int64(statement, 1))
      let bytes = Int(sqlite3_column_int64(statement, 2))
      guard (0...limits.maxTileAttempts).contains(tiles), (tiles...limits.maxBodyBytes).contains(bytes),
            sqlite3_step(statement) == SQLITE_DONE
      else { return nil }
      return Charges(tileAttempts: tiles, reservedBytes: bytes)
    }

    func record(_ next: Charges, replacing expected: Charges, identity: String) -> ReservationWrite {
      #if TP_MAP_TRANSPORT_FIXTURE
      if fixtureWriteLimit.consume(.reservation) {
        // Force a real SQLITE_FULL during this update via connection-local temporary pages.
        let configured = sqlite3_exec(db, """
          CREATE TEMP TABLE fixture_pressure (bytes BLOB);
          PRAGMA temp.max_page_count=2;
          CREATE TEMP TRIGGER fixture_full AFTER UPDATE ON main.request_budget BEGIN
            INSERT INTO fixture_pressure VALUES (zeroblob(32768));
          END;
          """, nil, nil, nil)
        guard configured == SQLITE_OK else { return .unavailable }
      }
      #endif
      let result = sqlite3_exec(db, """
        UPDATE request_budget SET tile_attempts=\(next.tileAttempts), reserved_bytes=\(next.reservedBytes)
        WHERE slot=1 AND scope_hash='\(identity)'
          AND tile_attempts=\(expected.tileAttempts) AND reserved_bytes=\(expected.reservedBytes)
        """, nil, nil, nil)
      if result == SQLITE_FULL { return .storageFull }
      return result == SQLITE_OK && sqlite3_changes(db) == 1 ? .recorded : .unavailable
    }
  }
}
