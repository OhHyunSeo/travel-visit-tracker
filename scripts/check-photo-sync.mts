import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer, type Server } from "node:http";
import { advanceDwell } from "../travel_visit_tracker/src/domain/dwell.ts";
import { groupRegionHistory } from "../travel_visit_tracker/src/domain/regionHistory.ts";
import type { Photo } from "../travel_visit_tracker/src/domain/types.ts";
import {
  AuthClient,
  sessionOwner,
  type Session,
} from "../travel_visit_tracker/src/services/authClient.ts";
import {
  PhotoFileError,
  PhotoSyncClient,
  type PreparedPhotoFile,
} from "../travel_visit_tracker/src/services/photoSync.ts";
import {
  PhotoBackupCoordinator,
  type PhotoBackupConsent,
} from "../travel_visit_tracker/src/services/photoBackup.ts";
import { VisitBackupCoordinator } from "../travel_visit_tracker/src/services/visitBackup.ts";
import { VisitSyncClient } from "../travel_visit_tracker/src/services/visitSync.ts";
import {
  Repository,
  type SqlConnection,
} from "../travel_visit_tracker/src/storage/repository.ts";

import { RestoreCoordinator } from "../travel_visit_tracker/src/services/restore.ts";
import {
  RestoreClient,
  RestoreFileError,
} from "../travel_visit_tracker/src/services/restoreSync.ts";
import {
  restoredPhotoUri,
  type RestoredPhotoFile,
  type RestoredFileCondition,
  type RemotePhoto,
} from "../travel_visit_tracker/src/storage/restore.ts";

const require = createRequire(new URL("../backend/server.js", import.meta.url));
const { createBackend } = require("./src/app.js");
const snapshots = require("./scripts/storage-snapshot.js");
const sharp = require("sharp");
const directory = await mkdtemp(
  join(tmpdir(), "trip-painting-photo-sync-check-"),
);
const attachmentDirectory = join(directory, "attachments");
const serverUploads = join(directory, "uploads");
const mobilePath = join(directory, "mobile.sqlite");
const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
let backend: Awaited<ReturnType<typeof createBackend>> | undefined;
let server: Server | undefined;
let deadlineServer: Server | undefined;
let database: DatabaseSync | undefined;
let restoreDatabase: DatabaseSync | undefined;

function adapter(db: DatabaseSync): SqlConnection {
  return {
    exec: async (sql) => {
      db.exec(sql);
    },
    run: async (sql, ...params) => ({
      changes: Number(db.prepare(sql).run(...params).changes),
    }),
    first: async <T,>(sql: string, ...params: (string | number | null)[]) =>
      (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T,>(sql: string, ...params: (string | number | null)[]) =>
      db.prepare(sql).all(...params) as T[],
  };
}
async function serverFileHashes(
  root = serverUploads,
  prefix = "",
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of (await readdir(root, { withFileTypes: true })).sort(
    (a, b) => a.name.localeCompare(b.name),
  )) {
    const name = prefix + entry.name;
    const target = join(root, entry.name);
    if (entry.isDirectory())
      Object.assign(result, await serverFileHashes(target, name + "/"));
    else result[name] = hash(await readFile(target));
  }
  return result;
}

const originalStorage = { dbPath: join(directory, "server.sqlite"), uploadsDir: serverUploads };
async function startBackend(storage: typeof originalStorage, port = 0) {
  backend = await createBackend({
    jwtSecret: randomBytes(32).toString("hex"),
    ...storage,
    logging: false,
  });
  return new Promise<Server>((resolve, reject) => {
    const listener = backend!.app.listen(port, "127.0.0.1", () =>
      resolve(listener),
    );
    listener.once("error", reject);
  });
}

try {
  await mkdir(attachmentDirectory);
  server = await startBackend(originalStorage);
  const apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = new AuthClient();
  const accountA = await auth.signIn(
    apiUrl,
    "photo-a@example.test",
    "synthetic-photo-password-a",
    "Synthetic photo A",
  );
  const accountB = await auth.signIn(
    apiUrl,
    "photo-b@example.test",
    "synthetic-photo-password-b",
    "Synthetic photo B",
  );
  let session: Session | null = accountA;
  database = new DatabaseSync(mobilePath);
  let connection = adapter(database);
  const repositoryForOwner = async (owner: string) =>
    new Repository(connection, owner);
  let repository = await repositoryForOwner(sessionOwner(accountA));
  const regionId = "gb:synthetic-photo-region";
  const initialize = async () =>
    repository.initialize(
      { id: "synthetic-photo-pack", version: "test", count: 1 },
      [{ id: regionId, name: "합성 사진 지역" }],
    );
  await initialize();
  await repository.activateOwner();
  assert.equal(
    (database.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
    5,
  );
  const epoch = 1700000000000.25;
  let clock = epoch + 1000000;
  let photoTime = epoch + 400000;
  const png: Buffer = await sharp({
    create: { width: 8, height: 6, channels: 3, background: "#118866" },
  })
    .png()
    .toBuffer();
  const otherPng: Buffer = await sharp({
    create: { width: 8, height: 6, channels: 3, background: "#cc4422" },
  })
    .png()
    .toBuffer();
  const jpeg: Buffer = await sharp({
    create: { width: 8, height: 6, channels: 3, background: "#2244aa" },
  })
    .jpeg()
    .toBuffer();
  const consent = (account: Session): PhotoBackupConsent => {
    assert.ok(account.token);
    return { ownerId: sessionOwner(account), token: account.token };
  };
  const consentA = consent(accountA);
  const seedVisit = async (
    startedAt: number,
    id = randomUUID(),
    candidateId = randomUUID(),
  ) => {
    await repository.setRecording(false);
    await repository.setRecording(true);
    for (let offset = 0; offset <= 300000; offset += 60000)
      await repository.processObservation(
        (previous) =>
          advanceDwell(
            previous,
            {
              longitude: 127,
              latitude: 37,
              accuracy: 10,
              timestamp: startedAt + offset,
              regionId,
              boundaryDistanceM: 100,
            },
            startedAt + offset,
            () => candidateId,
          ),
        () => id,
      );
    await repository.setRecording(false);
    return id;
  };
  const visitId = await seedVisit(epoch);
  const relativeFiles = new Map<string, string>();
  const addPhoto = async (
    parentId: string,
    extension: string,
    bytes?: Uint8Array,
    relative = false,
  ) => {
    const id = randomUUID();
    const filename = join(attachmentDirectory, `${id}.${extension}`);
    if (bytes !== undefined) await writeFile(filename, bytes);
    const photo: Photo = {
      id,
      visitId: parentId,
      uri: relative ? `visit-photos/${id}.${extension}` : pathToFileURL(filename).href,
      createdAt: (photoTime += 0.5),
    };
    if (relative) relativeFiles.set(photo.uri, filename);
    await repository.addPhoto(photo);
    return { photo, filename };
  };
  let loads = 0,
    disposals = 0;
  const fileLoader = async (uri: string): Promise<PreparedPhotoFile> => {
    const filename = relativeFiles.get(uri) ?? fileURLToPath(uri);
    // Only this script's generated attachments may enter the loader.
    assert.equal(filename.startsWith(attachmentDirectory + "/"), true);
    if (![".jpg", ".jpeg", ".png"].includes(extname(filename)))
      throw new PhotoFileError("unsupported");
    let bytes: Buffer;
    try {
      bytes = await readFile(filename);
    } catch {
      throw new PhotoFileError("missing");
    }
    if (bytes.length > 10 * 1024 * 1024) throw new PhotoFileError("tooLarge");
    let format: string;
    try {
      const decoded = await sharp(bytes, {
        limitInputPixels: 25000000,
      }).metadata();
      format = decoded.format;
      assert.ok(["jpeg", "png"].includes(format));
    } catch {
      throw new PhotoFileError("invalid");
    }
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/png";
    loads++;
    return {
      fingerprint: { sha256: hash(bytes), byteLength: bytes.length, mimeType },
      body: new Blob([new Uint8Array(bytes)], { type: mimeType }),
      dispose: async () => {
        disposals++;
      },
    };
  };
  const visitBackup = new VisitBackupCoordinator(
    () => session,
    repositoryForOwner,
    new VisitSyncClient(fetch, true),
    () => clock,
  );
  const beforePhotos = async (expected: PhotoBackupConsent) => {
    assert.ok(session?.token);
    assert.equal(sessionOwner(session), expected.ownerId);
    assert.equal(session.token, expected.token);
    await visitBackup.run(true);
    assert.equal(
      (await (await repositoryForOwner(expected.ownerId)).visitBackupState())
        .pendingVisits,
      0,
    );
  };
  const requests: {
    operationId: string;
    photoId: string;
    visitId: string;
    createdAt: string;
    sha256: string;
    status: number;
  }[] = [];
  let loseResponseFor: string | null = null;
  let switchAccountAfter: string | null = null;
  const send: typeof fetch = async (input, options) => {
    const form = options?.body;
    assert.ok(form instanceof FormData);
    const file = form.get("file");
    assert.ok(file instanceof Blob);
    const sent = {
      operationId: String(form.get("operationId")),
      photoId: String(form.get("id")),
      visitId: String(form.get("visitId")),
      createdAt: String(form.get("createdAt")),
      sha256: hash(new Uint8Array(await file.arrayBuffer())),
      status: 0,
    };
    const response = await fetch(input, options);
    sent.status = response.status;
    requests.push(sent);
    if (sent.photoId === loseResponseFor && response.status === 200) {
      loseResponseFor = null;
      await response.body?.cancel();
      throw new Error("synthetic photo response loss after server commit");
    }
    if (sent.photoId === switchAccountAfter && response.status === 200) {
      switchAccountAfter = null;
      session = accountB;
      await (await repositoryForOwner(sessionOwner(accountB))).activateOwner();
    }
    return response;
  };
  const coordinator = () =>
    new PhotoBackupCoordinator(
      () => session,
      repositoryForOwner,
      new PhotoSyncClient(send, true),
      fileLoader,
      beforePhotos,
      () => true,
      () => clock,
    );
  const countServer = async (table: string) =>
    (await backend!.db.get(`SELECT COUNT(*) AS count FROM ${table}`)).count;
  const photoMetadata = (id: string, ownerId = sessionOwner(accountA)) =>
    database!
      .prepare(
        "SELECT * FROM photo_backup_metadata WHERE owner_id=? AND photo_id=?",
      )
      .get(ownerId, id) as {
      operation_id: string;
      serialized_payload: string;
      sha256: string;
      byte_length: number;
      mime_type: string;
      revision: number | null;
      original_path: string | null;
      thumbnail_path: string | null;
      uploaded_at: number | null;
    };
  const pendingIds = async () =>
    (await repository.pendingPhotoOperations()).map(
      (operation) => operation.entityId,
    );

  const first = await addPhoto(visitId, "png", png);
  const firstOperation = (await repository.pendingPhotoOperations())[0];
  assert.ok(firstOperation);
  loseResponseFor = first.photo.id;
  const lost = await coordinator().run(consentA);
  assert.equal(lost.acknowledged, 0);
  assert.deepEqual(await pendingIds(), [first.photo.id]);
  assert.equal(await countServer("visits"), 1);
  assert.equal(await countServer("visit_photos"), 1);
  assert.equal(await countServer("photo_sync_operations"), 1);
  assert.equal(photoMetadata(first.photo.id).sha256, hash(png));
  assert.equal(photoMetadata(first.photo.id).operation_id, firstOperation.id);
  assert.equal(
    photoMetadata(first.photo.id).serialized_payload,
    firstOperation.serializedPayload,
  );
  assert.equal(photoMetadata(first.photo.id).uploaded_at, null);
  assert.deepEqual(await readFile(first.filename), png);
  const firstFiles = await serverFileHashes();
  assert.equal(Object.keys(firstFiles).length, 2);

  database.close();
  database = new DatabaseSync(mobilePath);
  connection = adapter(database);
  repository = await repositoryForOwner(sessionOwner(accountA));
  await initialize();
  assert.equal(photoMetadata(first.photo.id).sha256, hash(png));
  assert.equal(
    (await repository.pendingPhotoOperations())[0].id,
    firstOperation.id,
  );
  assert.equal((await repository.pendingPhotoOperations())[0].attempts, 1);

  // A local ACK failure must roll back remote metadata and queue deletion together.
  database.exec(
    `CREATE TRIGGER fail_photo_ack BEFORE DELETE ON outbox WHEN OLD.entity_type='photo' AND OLD.id='${firstOperation.id}' BEGIN SELECT RAISE(ABORT, 'synthetic photo ACK failure'); END;`,
  );
  const failedAck = await coordinator().run(consentA);
  assert.equal(failedAck.acknowledged, 0);
  assert.deepEqual(await pendingIds(), [first.photo.id]);
  assert.equal(photoMetadata(first.photo.id).uploaded_at, null);
  assert.equal(photoMetadata(first.photo.id).revision, null);
  assert.equal(photoMetadata(first.photo.id).original_path, null);
  assert.equal(photoMetadata(first.photo.id).thumbnail_path, null);
  assert.equal(await countServer("photo_sync_operations"), 1);
  assert.deepEqual(await serverFileHashes(), firstFiles);
  assert.deepEqual(await readFile(first.filename), png);
  database.exec("DROP TRIGGER fail_photo_ack");

  // A receipt survived but the server file did not. If the replacement cannot
  // be linked, the client must retain the same operation and its local copy.
  const serverOriginal = async () =>
    (await backend!.db.get(
      "SELECT filename FROM visit_photos WHERE user_id=? AND id=?",
      [accountA.user.id, first.photo.id],
    )).filename;
  const oldName = await serverOriginal();
  await rename(join(serverUploads, oldName), join(directory, "removed-from-server.png"));
  const missingFiles = await serverFileHashes();
  await backend!.db.exec(
    "CREATE TRIGGER skip_repair BEFORE UPDATE OF filename ON visit_photos BEGIN SELECT RAISE(IGNORE); END;",
  );
  const failedRepair = await coordinator().run(consentA);
  assert.equal(failedRepair.acknowledged, 0);
  assert.equal(requests.at(-1)?.status, 500);
  assert.deepEqual(await pendingIds(), [first.photo.id]);
  assert.equal((await repository.pendingPhotoOperations())[0].id, firstOperation.id);
  assert.equal(photoMetadata(first.photo.id).uploaded_at, null);
  assert.deepEqual(await readFile(first.filename), png);
  assert.deepEqual(await serverFileHashes(), missingFiles);
  await backend!.db.exec("DROP TRIGGER skip_repair");
  const replayed = await coordinator().run(consentA);
  assert.equal(replayed.acknowledged, 1);
  assert.deepEqual(await repository.photoBackupState(), {
    pendingPhotos: 0,
    backedUpPhotos: 1,
  });
  assert.equal(photoMetadata(first.photo.id).uploaded_at, clock);
  assert.ok(photoMetadata(first.photo.id).revision! > 0);
  assert.equal(
    photoMetadata(first.photo.id).original_path,
    `/api/visit-photos/${first.photo.id}/original`,
  );
  const newName = await serverOriginal();
  assert.notEqual(newName, oldName);
  assert.deepEqual(await serverFileHashes(), { ...missingFiles, [newName]: hash(png) });
  assert.deepEqual(await readFile(join(serverUploads, newName)), png);
  assert.deepEqual(await readFile(first.filename), png);
  assert.equal(await countServer("visit_photos"), 1);
  assert.equal(await countServer("photo_sync_operations"), 1);
  assert.deepEqual(
    requests.slice(0, 4).map(({ status: _status, ...request }) => request),
    Array.from({ length: 4 }, () => ({
      operationId: firstOperation.id,
      photoId: first.photo.id,
      visitId,
      createdAt: String(first.photo.createdAt),
      sha256: hash(png),
    })),
  );

  const unsupported = await addPhoto(
    visitId,
    "heic",
    Buffer.from("synthetic unsupported HEIC attachment"),
  );
  const missing = await addPhoto(visitId, "jpg");
  const supported = await addPhoto(visitId, "jpg", jpeg);
  const beforeUnsupported = requests.length;
  const skipped = await coordinator().run(consentA);
  assert.equal(skipped.acknowledged, 1);
  assert.equal(skipped.skipped, 2);
  assert.equal(requests.length - beforeUnsupported, 1);
  assert.deepEqual(await pendingIds(), [
    unsupported.photo.id,
    missing.photo.id,
  ]);
  assert.equal(photoMetadata(unsupported.photo.id), undefined);
  assert.deepEqual(await readFile(supported.filename), jpeg);
  assert.equal(await countServer("visit_photos"), 2);

  const changed = await addPhoto(visitId, "png", png);
  loseResponseFor = changed.photo.id;
  await coordinator().run(consentA);
  const fixedFingerprint = { ...photoMetadata(changed.photo.id) };
  assert.equal(fixedFingerprint.sha256, hash(png));
  await writeFile(changed.filename, otherPng);
  const beforeChanged = requests.length;
  const rejectedChange = await coordinator().run(consentA);
  assert.equal(rejectedChange.acknowledged, 0);
  assert.equal(requests.length, beforeChanged);
  assert.equal(photoMetadata(changed.photo.id).sha256, fixedFingerprint.sha256);
  assert.equal(
    photoMetadata(changed.photo.id).operation_id,
    fixedFingerprint.operation_id,
  );
  assert.equal(photoMetadata(changed.photo.id).uploaded_at, null);
  assert.ok((await pendingIds()).includes(changed.photo.id));
  assert.deepEqual(await readFile(changed.filename), otherPng);
  await writeFile(changed.filename, png);
  assert.equal((await coordinator().run(consentA)).acknowledged, 1);
  assert.deepEqual(await readFile(changed.filename), png);

  const late = await addPhoto(visitId, "jpg", jpeg);
  switchAccountAfter = late.photo.id;
  const crossed = await coordinator().run(consentA);
  assert.equal(crossed.paused, true);
  assert.equal(crossed.acknowledged, 0);
  assert.equal(photoMetadata(late.photo.id).uploaded_at, null);
  assert.equal(
    (
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM outbox WHERE owner_id=? AND entity_id=?",
        )
        .get(sessionOwner(accountA), late.photo.id) as { count: number }
    ).count,
    1,
  );
  const requestsBeforeStaleConsent = requests.length;
  assert.equal((await coordinator().run(consentA)).paused, true);
  assert.equal(requests.length, requestsBeforeStaleConsent);
  const bRepository = await repositoryForOwner(sessionOwner(accountB));
  assert.deepEqual(await bRepository.photoBackupState(), {
    pendingPhotos: 0,
    backedUpPhotos: 0,
  });
  const privateList = await fetch(`${apiUrl}/api/visit-photos`, {
    headers: { Authorization: `Bearer ${accountB.token}` },
  });
  assert.deepEqual((await privateList.json()).photos, []);
  session = accountA;
  repository = await repositoryForOwner(sessionOwner(accountA));
  await repository.activateOwner();
  const lateFiles = await serverFileHashes();
  assert.equal((await coordinator().run(consentA)).acknowledged, 1);
  assert.deepEqual(await serverFileHashes(), lateFiles);
  assert.deepEqual(await readFile(late.filename), jpeg);

  const deletedVisit = await seedVisit(epoch + 2000000);
  const orphaned = await addPhoto(deletedVisit, "jpg", jpeg);
  await visitBackup.run(true);
  const deletion = await fetch(`${apiUrl}/api/visits/sync`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accountA.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      operations: [
        {
          id: randomUUID(),
          entityType: "visit",
          entityId: deletedVisit,
          operation: "delete",
          payload: { id: deletedVisit, deletedAt: epoch + 3000000 },
        },
      ],
    }),
  });
  assert.equal(deletion.status, 200);
  const beforeDeleted = await serverFileHashes();
  const protectedParent = await coordinator().run(consentA);
  assert.equal(protectedParent.acknowledged, 0);
  assert.equal(requests.at(-1)!.status, 409);
  assert.ok((await pendingIds()).includes(orphaned.photo.id));
  assert.equal(photoMetadata(orphaned.photo.id).uploaded_at, null);
  assert.deepEqual(await readFile(orphaned.filename), jpeg);
  assert.deepEqual(await serverFileHashes(), beforeDeleted);
  assert.equal(await countServer("visit_photos"), 4);
  assert.equal(await countServer("photo_sync_operations"), 4);
  assert.deepEqual(await repository.photoBackupState(), {
    pendingPhotos: 3,
    backedUpPhotos: 4,
  });
  assert.deepEqual(
    await readFile(unsupported.filename),
    Buffer.from("synthetic unsupported HEIC attachment"),
  );
  await assert.rejects(readFile(missing.filename), { code: "ENOENT" });
  assert.equal(
    (await repository.snapshot(false)).photos.find(
      (photo) => photo.id === first.photo.id,
    )!.uri,
    first.photo.uri,
  );

  // A second owner can use the same visit, photo and operation IDs with different bytes.
  const accountRows = (ownerId: string) =>
    ["visits", "photos", "outbox", "photo_backup_metadata"].map((table) =>
      database!
        .prepare(`SELECT * FROM ${table} WHERE owner_id=? ORDER BY rowid`)
        .all(ownerId),
    );
  const originalA = accountRows(sessionOwner(accountA));
  const sharedSessionId = (await repository.snapshot(false)).visits.find(
    (visit) => visit.id === visitId,
  )!.sessionId;
  session = accountB;
  repository = await repositoryForOwner(sessionOwner(accountB));
  await repository.activateOwner();
  await seedVisit(epoch + 4000000, visitId, sharedSessionId);
  const bFilename = join(attachmentDirectory, `owner-b-${first.photo.id}.png`);
  await writeFile(bFilename, otherPng);
  await repository.addPhoto({
    ...first.photo,
    uri: pathToFileURL(bFilename).href,
  });
  loseResponseFor = first.photo.id;
  assert.equal((await coordinator().run(consent(accountB))).acknowledged, 0);
  assert.equal(
    photoMetadata(first.photo.id, sessionOwner(accountB)).sha256,
    hash(otherPng),
  );
  assert.equal(
    photoMetadata(first.photo.id, sessionOwner(accountB)).uploaded_at,
    null,
  );
  assert.deepEqual(accountRows(sessionOwner(accountA)), originalA);
  const bothOwnersFiles = await serverFileHashes();
  database.close();
  database = new DatabaseSync(mobilePath);
  connection = adapter(database);
  repository = await repositoryForOwner(sessionOwner(accountB));
  await initialize();
  assert.equal((await coordinator().run(consent(accountB))).acknowledged, 1);
  assert.deepEqual(await serverFileHashes(), bothOwnersFiles);
  assert.deepEqual(accountRows(sessionOwner(accountA)), originalA);
  for (const [account, expected] of [
    [accountA, png],
    [accountB, otherPng],
  ] as const) {
    const response = await fetch(
      `${apiUrl}/api/visit-photos/${first.photo.id}/original`,
      {
        headers: { Authorization: `Bearer ${account.token}` },
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
  }
  assert.equal(await countServer("visit_photos"), 5);
  assert.equal(await countServer("photo_sync_operations"), 5);
  // A fresh isolated device discovers pages, persists a lost-download retry, and
  // restores the same UUID for two owners without touching the source device.
  const restorePath = join(directory, "restored-mobile.sqlite");
  const restoreFiles = join(directory, "restored-files");
  await mkdir(restoreFiles);
  restoreDatabase = new DatabaseSync(restorePath);
  let restoreSession = accountA;
  const restoredRepository = () =>
    new Repository(adapter(restoreDatabase!), sessionOwner(restoreSession));
  await restoredRepository().initialize(
    { id: "synthetic-photo-pack", version: "test", count: 1 },
    [{ id: regionId, name: "합성 사진 지역" }],
  );
  await restoredRepository().activateOwner();
  let loseDownload = true;
  let restoreDownloads = 0;
  let stalledResponse: false | "list" | "download" = false;
  let deadlineOrigin = "";
  let partialBytesRead = 0;
  const restoreSend: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/original")) restoreDownloads++;
    const pathname = new URL(String(url)).pathname;
    if (
      (stalledResponse === "list" && pathname === "/api/visits") ||
      (stalledResponse === "download" && pathname.endsWith("/original"))
    ) {
      stalledResponse = false;
      // Deliberately ignore abort to exercise the independent request deadline
      // with a real HTTP body, not a synthetic resolved/rejected fetch promise.
      const address = new URL(String(url));
      const response = await fetch(
        deadlineOrigin + address.pathname + address.search,
        { ...init, signal: undefined },
      );
      assert.ok(response.body);
      return new Response(
        response.body.pipeThrough(
          new TransformStream({
            transform(chunk, stream) {
              partialBytesRead += chunk.byteLength;
              stream.enqueue(chunk);
            },
          }),
        ),
        { status: response.status, headers: response.headers },
      );
    }
    const response = await fetch(url, init);
    if (loseDownload && String(url).endsWith("/original") && response.ok) {
      loseDownload = false;
      await response.body?.cancel();
      throw new Error("synthetic download response loss");
    }
    return response;
  };
  const stageRestored = async (photo: RemotePhoto, bytes: Uint8Array) => {
    if (bytes.length !== photo.byteLength || hash(bytes) !== photo.sha256)
      throw new RestoreFileError("invalid");
    const filename = `restored-${randomUUID()}.${photo.mimeType === "image/png" ? "png" : "jpg"}`;
    const absolute = join(restoreFiles, filename);
    await writeFile(absolute, bytes, { flag: "wx" });
    return {
      uri: `visit-photos/${filename}`,
      dispose: async (keep: boolean) => {
        if (!keep) await rm(absolute);
      },
    };
  };
  const restore = (getRepository = restoredRepository, getSession = () => restoreSession) =>
    new RestoreCoordinator(
      getSession,
      async () => getRepository(),
      new RestoreClient(restoreSend, true),
      stageRestored,
      async (candidate: RestoredPhotoFile): Promise<RestoredFileCondition> => {
        assert.ok(restoredPhotoUri(candidate.uri));
        try {
          const bytes = await readFile(
            join(restoreFiles, candidate.uri.split("/").at(-1)!),
          );
          return bytes.length === candidate.photo.byteLength &&
            hash(bytes) === candidate.photo.sha256
            ? "valid"
            : "damaged";
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return "missing";
          throw error;
        }
      },
    );
  const interruptedRestore = await restore().run(consent(accountA));
  assert.equal(interruptedRestore.downloaded, 0);
  assert.ok((await restoredRepository().restoration.state()).pendingPhotos > 0);
  restoreDatabase.close();
  restoreDatabase = new DatabaseSync(restorePath);
  assert.equal((await restore().run(consent(accountA))).downloaded, 4);
  assert.equal((await restore().run(consent(accountA))).downloaded, 0);
  const restoredPhotoA = (
    await restoredRepository().snapshot(false)
  ).photos.find((p) => p.id === first.photo.id)!;
  assert.deepEqual(
    await readFile(join(restoreFiles, restoredPhotoA.uri.split("/").at(-1)!)),
    png,
  );
  // Hold an actual partial list/file response open. A cancellation-insensitive
  // transport must neither pin the coordinator nor advance storage after expiry.
  deadlineServer = await new Promise<Server>((resolve, reject) => {
    const listener = createServer((request, response) => {
      void (async () => {
        const original = await fetch(apiUrl + request.url, {
          headers: { Authorization: request.headers.authorization ?? "" },
        });
        assert.equal(original.status, 200);
        const body = new Uint8Array(await original.arrayBuffer());
        assert.ok(body.byteLength > 16);
        response.writeHead(200, {
          "Content-Type": original.headers.get("content-type")!,
          "Content-Length": String(body.byteLength),
        });
        response.write(body.slice(0, 16));
        // No end(): only the restore client's deadline can finish this request.
      })().catch(() => response.destroy());
    });
    listener.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  deadlineOrigin = `http://127.0.0.1:${(deadlineServer.address() as { port: number }).port}`;
  const stateBeforeDeadline = await restoredRepository().restoration.state();
  assert.equal(stateBeforeDeadline.listIncomplete, false);
  const rowsBeforeDeadline = (await restoredRepository().snapshot(false))
    .photos;
  stalledResponse = "list";
  const listStart = performance.now();
  const stalledList = await restore().run(consent(accountA));
  const listElapsed = performance.now() - listStart;
  assert.ok(listElapsed >= 9900 && listElapsed < 20000);
  assert.equal(partialBytesRead, 16);
  assert.equal(stalledList.downloaded, 0);
  assert.match(stalledList.message, /복원 대기/);
  // The unfinished-list reminder is the only change. No cursor or queue may advance.
  assert.deepEqual(
    await restoredRepository().restoration.state(),
    { ...stateBeforeDeadline, listIncomplete: true },
  );
  assert.deepEqual(
    (await restoredRepository().snapshot(false)).photos,
    rowsBeforeDeadline,
  );
  // A previously completed download can become empty or disappear. Recheck it,
  // keep the damaged file, and atomically link a fresh verified path on retry.
  const damagedPath = join(restoreFiles, restoredPhotoA.uri.split("/").at(-1)!);
  await writeFile(damagedPath, new Uint8Array());
  const filesBeforeDeadline = (await readdir(restoreFiles)).sort();
  partialBytesRead = 0;
  stalledResponse = "download";
  const downloadStart = performance.now();
  const stalledDownload = await restore().run(consent(accountA));
  const downloadElapsed = performance.now() - downloadStart;
  assert.ok(downloadElapsed >= 29900 && downloadElapsed < 45000);
  assert.equal(partialBytesRead, 16);
  assert.equal(stalledDownload.downloaded, 0);
  assert.equal(stalledDownload.pending, 1);
  // Both lists are now committed. A stalled file is tracked by its queue row instead.
  assert.equal((await restoredRepository().restoration.state()).listIncomplete, false);
  assert.equal((await readFile(damagedPath)).byteLength, 0);
  assert.deepEqual((await readdir(restoreFiles)).sort(), filesBeforeDeadline);
  assert.deepEqual(
    (await restoredRepository().snapshot(false)).photos,
    rowsBeforeDeadline,
  );
  restoreDatabase.close();
  restoreDatabase = new DatabaseSync(restorePath);
  assert.equal(
    (await restoredRepository().restoration.state()).pendingPhotos,
    1,
  );
  const repaired = await restore().run(consent(accountA));
  assert.equal(repaired.repaired, 1);
  assert.equal(repaired.downloaded, 1);
  const repairedA = (await restoredRepository().snapshot(false)).photos.find(
    (p) => p.id === first.photo.id,
  )!;
  assert.notEqual(repairedA.uri, restoredPhotoA.uri);
  assert.equal((await readFile(damagedPath)).length, 0);
  assert.deepEqual(
    await readFile(join(restoreFiles, repairedA.uri.split("/").at(-1)!)),
    png,
  );
  console.log(
    `PASS: actual partial HTTP list/file deadlines (${Math.round(listElapsed)}ms/${Math.round(downloadElapsed)}ms), unchanged cursors/originals, no partial registration, SQLite reopen and explicit verified-copy retry`,
  );
  const missingPath = join(restoreFiles, repairedA.uri.split("/").at(-1)!);
  await rm(missingPath);
  assert.equal((await restore().run(consent(accountA))).repaired, 1);
  const beforeSqlFailure = (
    await restoredRepository().snapshot(false)
  ).photos.find((p) => p.id === first.photo.id)!;
  await writeFile(
    join(restoreFiles, beforeSqlFailure.uri.split("/").at(-1)!),
    new Uint8Array(),
  );
  restoreDatabase.exec(
    `CREATE TRIGGER fail_restore_repair BEFORE UPDATE OF uri ON photos BEGIN SELECT RAISE(ABORT,'synthetic repair commit failure'); END;`,
  );
  const fileNamesBefore = (await readdir(restoreFiles)).sort();
  assert.equal((await restore().run(consent(accountA))).repaired, 0);
  assert.equal(
    (await restoredRepository().restoration.state()).pendingPhotos,
    1,
  );
  assert.deepEqual((await readdir(restoreFiles)).sort(), fileNamesBefore);
  assert.equal(
    (await restoredRepository().snapshot(false)).photos.find(
      (p) => p.id === first.photo.id,
    )!.uri,
    beforeSqlFailure.uri,
  );
  restoreDatabase.exec("DROP TRIGGER fail_restore_repair");
  assert.equal((await restore().run(consent(accountA))).repaired, 1);
  assert.equal((await restoredRepository().snapshot(false)).photos.length, 4);
  assert.deepEqual(await readFile(first.filename), png);
  assert.deepEqual(await serverFileHashes(), bothOwnersFiles);
  restoreSession = accountB;
  await restoredRepository().activateOwner();
  assert.equal((await restore().run(consent(accountB))).downloaded, 1);
  const restoredPhotoB = (
    await restoredRepository().snapshot(false)
  ).photos.find((p) => p.id === first.photo.id)!;
  assert.notEqual(restoredPhotoB.uri, restoredPhotoA.uri);
  assert.deepEqual(
    await readFile(join(restoreFiles, restoredPhotoB.uri.split("/").at(-1)!)),
    otherPng,
  );
  assert.deepEqual(restoreDatabase.prepare("SELECT * FROM outbox").all(), []);
  assert.deepEqual(
    restoreDatabase.prepare("PRAGMA foreign_key_check").all(),
    [],
  );
  assert.deepEqual(
    await repository.deleteVisit(visitId, randomUUID(), epoch + 5000000),
    [pathToFileURL(bFilename).href],
  );
  await visitBackup.run(true);
  assert.deepEqual(accountRows(sessionOwner(accountA)), originalA);
  const hiddenB = await fetch(
    `${apiUrl}/api/visit-photos/${first.photo.id}/original`,
    {
      headers: { Authorization: `Bearer ${accountB.token}` },
    },
  );
  assert.equal(hiddenB.status, 404);
  await hiddenB.body?.cancel();
  const preservedA = await fetch(
    `${apiUrl}/api/visit-photos/${first.photo.id}/original`,
    {
      headers: { Authorization: `Bearer ${accountA.token}` },
    },
  );
  assert.equal(preservedA.status, 200);
  assert.deepEqual(Buffer.from(await preservedA.arrayBuffer()), png);
  assert.deepEqual(await readFile(first.filename), png);
  assert.deepEqual(await readFile(bFilename), otherPng);
  assert.equal((await restore().run(consent(accountB))).downloaded, 0);
  assert.equal((await restoredRepository().snapshot(false)).visits.length, 0);
  assert.equal(
    (await restoredRepository().restoration.state()).pendingPhotos,
    0,
  );
  assert.deepEqual(
    await readFile(join(restoreFiles, restoredPhotoB.uri.split("/").at(-1)!)),
    otherPng,
  );
  assert.deepEqual(accountRows(sessionOwner(accountA)), originalA);
  // Two independent mobile databases use the same account. A remote deletion
  // must not discard the second device's unsent attachment or resurrect its parent.
  const accountC = await auth.signIn(
    apiUrl,
    "photo-multiple-devices@example.test",
    "synthetic-multiple-devices-password",
    "Synthetic multiple devices",
  );
  session = accountC;
  repository = await repositoryForOwner(sessionOwner(accountC));
  await repository.activateOwner();
  clock = epoch + 10000000;
  const multiVisit = await seedVisit(epoch + 6000000);
  const multiPhoto = await addPhoto(multiVisit, "png", png);
  const consentC = consent(accountC);
  assert.equal((await coordinator().run(consentC)).acknowledged, 1);
  const sourceC = accountRows(sessionOwner(accountC));
  const serverBeforeSecondDevice = await serverFileHashes();
  const receiptsBeforeSecondDevice = await countServer("photo_sync_operations");
  restoreSession = accountC;
  await restoredRepository().activateOwner();
  assert.equal((await restore().run(consentC)).downloaded, 1);
  const secondDevicePhoto = (await restoredRepository().snapshot(false)).photos[0];
  assert.equal(secondDevicePhoto.id, multiPhoto.photo.id);
  assert.notEqual(secondDevicePhoto.uri, multiPhoto.photo.uri);
  assert.deepEqual(
    await readFile(join(restoreFiles, secondDevicePhoto.uri.split("/").at(-1)!)),
    png,
  );
  assert.deepEqual(accountRows(sessionOwner(accountC)), sourceC);
  assert.equal((await restoredRepository().pendingPhotoOperations()).length, 0);
  assert.equal((await restore().run(consentC)).downloaded, 0);
  assert.equal(await countServer("photo_sync_operations"), receiptsBeforeSecondDevice);
  assert.deepEqual(await serverFileHashes(), serverBeforeSecondDevice);

  const localPhoto: Photo = {
    id: randomUUID(),
    visitId: multiVisit,
    uri: pathToFileURL(join(restoreFiles, `local-${randomUUID()}.png`)).href,
    createdAt: epoch + 7000000,
  };
  await writeFile(fileURLToPath(localPhoto.uri), otherPng, { flag: "wx" });
  await restoredRepository().addPhoto(localPhoto);
  const secondDeviceRows = () =>
    ["visits", "photos", "outbox", "photo_backup_metadata"].map((table) =>
      restoreDatabase!
        .prepare(`SELECT * FROM ${table} WHERE owner_id=? ORDER BY rowid`)
        .all(sessionOwner(accountC)),
    );
  const secondDeviceBeforeDeletion = secondDeviceRows();
  const unsent = (await restoredRepository().pendingPhotoOperations())[0];
  assert.equal(unsent.entityId, localPhoto.id);
  await repository.deleteVisit(multiVisit, randomUUID(), epoch + 8000000);
  await visitBackup.run(true);
  assert.equal((await repository.visitBackupState()).pendingVisits, 0);
  const downloadsBeforeConflict = restoreDownloads;
  const blockedDeletion = await restore().run(consentC);
  assert.equal(blockedDeletion.downloaded, 0);
  assert.match(blockedDeletion.message, /서버에서 삭제된 방문/);
  assert.deepEqual((await restoredRepository().restoration.state()).heldPhotoIds, [localPhoto.id]);
  assert.equal(restoreDownloads, downloadsBeforeConflict);
  assert.equal((await restoredRepository().restoration.state()).pendingVisits, 1);
  assert.deepEqual(secondDeviceRows(), secondDeviceBeforeDeletion);
  assert.deepEqual(await readFile(fileURLToPath(localPhoto.uri)), otherPng);
  assert.deepEqual(
    await readFile(join(restoreFiles, secondDevicePhoto.uri.split("/").at(-1)!)),
    png,
  );

  const secondVisitBackup = new VisitBackupCoordinator(
    () => accountC,
    async () => restoredRepository(),
    new VisitSyncClient(fetch, true),
    () => clock,
  );
  let secondPhotoRequests = 0;
  let secondPhotoReads = 0;
  const secondPhotoBackup = new PhotoBackupCoordinator(
    () => accountC,
    async () => restoredRepository(),
    new PhotoSyncClient(async (url, init) => {
      secondPhotoRequests++;
      return fetch(url, init);
    }, true),
    async (uri) => {
      secondPhotoReads++;
      const filename = fileURLToPath(uri);
      assert.equal(filename.startsWith(restoreFiles + "/"), true);
      const bytes = await readFile(filename);
      assert.equal((await sharp(bytes).metadata()).format, "png");
      return {
        fingerprint: { sha256: hash(bytes), byteLength: bytes.length, mimeType: "image/png" },
        body: new Blob([new Uint8Array(bytes)], { type: "image/png" }),
        dispose: async () => {},
      };
    },
    async () => {
      await secondVisitBackup.run(true);
      assert.equal((await restoredRepository().visitBackupState()).pendingVisits, 0);
    },
    () => true,
    () => clock,
  );
  // Unlike the earlier unknown deletion (409), the restore already received this deletion.
  const retained = await secondPhotoBackup.run(consentC);
  assert.equal(retained.acknowledged, 0);
  assert.equal(retained.skipped, 1);
  assert.equal(secondPhotoReads, 0);
  assert.equal(secondPhotoRequests, 0);
  const stillUnsent = (await restoredRepository().pendingPhotoOperations())[0];
  assert.equal(stillUnsent.id, unsent.id);
  assert.equal(stillUnsent.serializedPayload, unsent.serializedPayload);
  assert.equal(stillUnsent.attempts, unsent.attempts);
  assert.equal(restoreDatabase.prepare("SELECT 1 FROM photo_backup_metadata WHERE owner_id=? AND photo_id=?")
    .get(sessionOwner(accountC), localPhoto.id), undefined);
  assert.equal(await countServer("photo_sync_operations"), receiptsBeforeSecondDevice);
  assert.deepEqual(await serverFileHashes(), serverBeforeSecondDevice);
  const deletedOriginal = await fetch(`${apiUrl}/api/visit-photos/${multiPhoto.photo.id}/original`, {
    headers: { Authorization: `Bearer ${accountC.token}` },
  });
  assert.equal(deletedOriginal.status, 404);
  await deletedOriginal.body?.cancel();
  assert.deepEqual(await readFile(multiPhoto.filename), png);
  assert.deepEqual(await readFile(fileURLToPath(localPhoto.uri)), otherPng);

  // A third empty device sees the tombstone without creating a fake visit or
  // downloading an attachment whose parent has already been deleted remotely.
  const thirdDevice = new DatabaseSync(join(directory, "third-mobile.sqlite"));
  try {
    const thirdRepository = new Repository(adapter(thirdDevice), sessionOwner(accountC));
    await thirdRepository.initialize(
      { id: "synthetic-photo-pack", version: "test", count: 1 },
      [{ id: regionId, name: "합성 사진 지역" }],
    );
    await thirdRepository.activateOwner();
    let thirdDownloads = 0;
    const thirdRestore = new RestoreCoordinator(
      () => accountC,
      async () => thirdRepository,
      new RestoreClient(async (url, init) => {
        if (String(url).endsWith("/original")) thirdDownloads++;
        return fetch(url, init);
      }, true),
      async () => { throw Error("Deleted parent must not stage a third-device photo"); },
      async () => { throw Error("Empty third device has no prior file to inspect"); },
    );
    const thirdResult = await thirdRestore.run(consentC);
    assert.equal(thirdResult.downloaded, 0);
    assert.equal(thirdResult.pending, 0);
    assert.equal(thirdDownloads, 0);
    assert.equal((await thirdRepository.snapshot(false)).visits.length, 0);
    assert.equal((await thirdRepository.snapshot(false)).photos.length, 0);
    assert.equal(thirdDevice.prepare("SELECT * FROM visits").all().length, 0);
    assert.equal(
      (thirdDevice.prepare("SELECT state FROM restore_visits WHERE owner_id=? AND id=?")
        .get(sessionOwner(accountC), multiVisit) as { state: string }).state,
      "applied",
    );
    assert.equal(thirdDevice.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.deepEqual(thirdDevice.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    thirdDevice.close();
  }
  restoreDatabase.close();
  restoreDatabase = new DatabaseSync(restorePath);
  assert.equal((await restoredRepository().restoration.state()).pendingVisits, 1);
  assert.deepEqual((await restoredRepository().restoration.state()).heldPhotoIds, [localPhoto.id]);
  assert.equal((await restoredRepository().pendingPhotoOperations())[0].id, unsent.id);
  assert.equal((await restore().run(consentC)).downloaded, 0);
  assert.equal((await restoredRepository().snapshot(false)).visits.length, 1);
  assert.equal((await restoredRepository().snapshot(false)).photos.length, 2);
  assert.deepEqual(await readFile(fileURLToPath(localPhoto.uri)), otherPng);

  // AT-18: start with an empty account, then repeat with C's existing deletion
  // and held attachment in the same region on the receiving device.
  const emptyAccount = await auth.signIn(
    apiUrl,
    "photo-guest-import@example.test",
    "synthetic-guest-import-password",
    "Synthetic guest import",
  );
  const guest = await repositoryForOwner("guest");
  await guest.activateOwner();
  repository = guest;
  const developmentId = randomUUID();
  await guest.developmentVisit(regionId, developmentId, epoch + 11000000);
  const developmentPhoto = await addPhoto(developmentId, "png", otherPng);
  for (const account of [emptyAccount, accountC]) {
    const automatic = account === accountC;
    const owner = sessionOwner(account);
    const target = await repositoryForOwner(owner);
    await target.activateOwner();
    await target.setVisitBackupEnabled(automatic);
    session = null;
    repository = guest;
    await guest.activateOwner();
    const start = epoch + (automatic ? 16000000 : 12000000);
    clock = start + 3000000;
    photoTime = start + 2000000;
    const firstId = await seedVisit(start);
    // Model two independent files. Only the synthetic selection disappears
    // before import. The product backup must read the attachment, not the selection.
    const selected = join(directory, `selection-${randomUUID()}.png`);
    await writeFile(selected, png, { flag: "wx" });
    const firstFile = await addPhoto(firstId, "png", await readFile(selected), !automatic);
    await rm(selected);
    assert.deepEqual(await readFile(firstFile.filename), png);
    const returnId = await seedVisit(start + 1000000);
    const returnFile = await addPhoto(returnId, "png", otherPng);
    const attachments = [firstFile, returnFile];
    const expected = { visits: 2, photos: 2 };
    assert.deepEqual(await guest.guestRecordCounts(), expected);
    assert.equal((await guest.snapshot(true)).visits.length, 3);
    assert.equal((await guest.snapshot(false)).visits.length, 2);
    session = account;
    repository = target;
    await target.activateOwner();
    assert.deepEqual(await target.importGuestRecords(), expected);
    assert.deepEqual(await target.importGuestRecords(), { visits: 0, photos: 0 });
    const remaining = await guest.snapshot(true);
    assert.deepEqual(remaining.visits.map((v) => v.id), [developmentId]);
    assert.deepEqual(remaining.photos.map((p) => p.id), [developmentPhoto.photo.id]);
    assert.equal(remaining.pending, 0);
    const assertQueue = async (visits: number, photos: number) => {
      const state = await target.visitBackupState();
      assert.equal(state.autoEnabled, automatic);
      assert.equal(state.pendingVisits, visits);
      assert.equal(state.pendingPhotos, photos);
      for (const { photo } of attachments) {
        const metadata = photoMetadata(photo.id, owner);
        if (photos) assert.equal(metadata, undefined);
        else assert.ok(metadata.uploaded_at);
      }
    };
    await assertQueue(2, 2);
    const sentBefore = requests.length;
    const autoCheck = await visitBackup.run(false);
    assert.equal(autoCheck.acknowledged, automatic ? 2 : 0);
    assert.equal(autoCheck.skipped, !automatic);
    await assertQueue(automatic ? 0 : 2, 2);
    assert.equal(requests.length, sentBefore);
    assert.equal((await coordinator().run(consent(account))).acknowledged, 2);
    await assertQueue(0, 0);
    assert.equal(requests.length - sentBefore, 2);
    const serverVisits = await backend.db.all(
      "SELECT id FROM visits WHERE user_id=? AND deleted_at IS NULL AND source='gps' ORDER BY confirmed_at DESC",
      [account.user.id],
    );
    assert.deepEqual(serverVisits.map((row: { id: string }) => row.id), [returnId, firstId]);

    restoreSession = account;
    const receiving = restoredRepository();
    await receiving.activateOwner();
    const before = restoreDownloads;
    assert.equal((await restore().run(consent(account))).downloaded, 2);
    assert.equal((await restore().run(consent(account))).downloaded, 0);
    assert.equal(restoreDownloads - before, 2);
    const snapshot = await receiving.snapshot(false);
    const history = groupRegionHistory(snapshot.visits, snapshot.photos);
    assert.equal(history.length, 1);
    assert.deepEqual(history[0].visits.map((v) => v.id),
      automatic ? [returnId, firstId, multiVisit] : [returnId, firstId]);
    assert.equal(snapshot.photos.length, automatic ? 4 : 2);
    for (const { photo, filename } of attachments) {
      const copy = snapshot.photos.find((p) => p.id === photo.id);
      assert.equal(copy?.visitId, photo.visitId);
      assert.ok(copy && restoredPhotoUri(copy.uri));
      assert.deepEqual(await readFile(join(restoreFiles, copy.uri.split("/").at(-1)!)),
        await readFile(filename));
    }
    const restored = await receiving.restoration.state();
    assert.equal(restored.pendingVisits, automatic ? 1 : 0);
    assert.equal(restored.pendingPhotos, 0);
    assert.deepEqual(restored.heldPhotoIds, automatic ? [localPhoto.id] : []);
    assert.deepEqual((await receiving.pendingPhotoOperations()).map((op) => op.id),
      automatic ? [unsent.id] : []);
    assert.equal(snapshot.pending, automatic ? 1 : 0);
    if (!automatic) {
      // One missing download, one healthy sibling, and two intact local attachments.
      const restoredPath = (uri: string) => {
        assert.ok(restoredPhotoUri(uri));
        return join(restoreFiles, uri.split("/").at(-1)!);
      };
      const missing = snapshot.photos.find((p) => p.id === firstFile.photo.id)!;
      const sibling = snapshot.photos.find((p) => p.id === returnFile.photo.id)!;
      await rm(restoredPath(missing.uri));
      const attempts = restoreDownloads;
      loseDownload = true;
      assert.equal((await restore().run(consent(account))).downloaded, 0);
      const waiting = await receiving.restoration.state();
      assert.equal(waiting.pendingPhotos, 1);
      assert.equal(waiting.damagedPhotos, 1);
      assert.equal(waiting.queuedRepairs, 1);
      assert.deepEqual((await receiving.snapshot(false)).photos, snapshot.photos);
      assert.deepEqual(await readFile(restoredPath(sibling.uri)), otherPng);
      const retried = await restore().run(consent(account));
      assert.equal(retried.repaired, 1);
      assert.equal(retried.downloaded, 1);
      assert.equal((await restore().run(consent(account))).downloaded, 0);
      assert.equal(restoreDownloads - attempts, 2);
      const recovered = await receiving.restoration.state();
      assert.equal(recovered.pendingPhotos, 0);
      assert.equal(recovered.damagedPhotos, 0);
      assert.equal(recovered.queuedRepairs, 0);
      const after = (await receiving.snapshot(false)).photos;
      assert.equal(after.length, 2);
      const fresh = after.find((p) => p.id === missing.id)!;
      assert.notEqual(fresh.uri, missing.uri);
      assert.deepEqual({ ...fresh }, { ...missing, uri: fresh.uri });
      assert.deepEqual(after.find((p) => p.id === sibling.id), sibling);
      assert.deepEqual(await readFile(restoredPath(fresh.uri)), png);
      assert.deepEqual(await readFile(restoredPath(sibling.uri)), otherPng);
      assert.deepEqual(await readFile(firstFile.filename), png);
      assert.deepEqual(await readFile(returnFile.filename), otherPng);
      console.log("PASS: removed selection, one interrupted repair, intact sibling and local copies");
      // The uploading device can recover just this one attachment, independently
      // of the second device's list, cursors and files.
      const attachment = await target.restoration.uploadedAttachment(firstFile.photo.id);
      assert.ok(attachment);
      const single = new RestoreCoordinator(
        () => account, async () => target,
        new RestoreClient(async (url, init) => {
          assert.equal(new URL(String(url)).pathname, attachment.photo.originalPath);
          return restoreSend(url, init);
        }, true),
        stageRestored,
        async (file) => {
          assert.equal(file.uri, firstFile.photo.uri);
          const data = await readFile(firstFile.filename);
          return hash(data) === file.photo.sha256 ? "valid" : "damaged";
        },
      );
      const selectedPhoto = { ...consent(account), attachment };
      const calls = restoreDownloads;
      const stateBefore = await target.restoration.state();
      assert.equal((await single.run(selectedPhoto)).checked, 1);
      assert.equal(restoreDownloads, calls);
      await writeFile(firstFile.filename, otherPng);
      loseDownload = true;
      assert.equal((await single.run(selectedPhoto)).downloaded, 0);
      assert.deepEqual(await target.restoration.uploadedAttachment(firstFile.photo.id), attachment);
      assert.equal((await single.run(selectedPhoto)).repaired, 1);
      assert.equal(restoreDownloads - calls, 2);
      const local = (await target.snapshot(false)).photos.find((p) => p.id === firstFile.photo.id)!;
      assert.deepEqual({ ...local }, { ...firstFile.photo, uri: local.uri });
      assert.notEqual(local.uri, fresh.uri);
      assert.deepEqual(await readFile(restoredPath(local.uri)), png);
      assert.deepEqual(await readFile(firstFile.filename), otherPng);
      assert.deepEqual(await readFile(restoredPath(fresh.uri)), png);
      assert.deepEqual(await target.restoration.state(), stateBefore);
      await assertQueue(0, 0);
      console.log("PASS: selected upload on source device, no healthy download, interrupted repair and preserved bytes");
    }
  }
  assert.deepEqual(await readFile(fileURLToPath(localPhoto.uri)), otherPng);
  assert.deepEqual(await readFile(developmentPhoto.filename), otherPng);
  // Only the visible visit is shown in the import confirmation. An earlier
  // deleted guest visit must not reach the account, even as a pair of operations.
  session = null;
  repository = guest;
  await guest.activateOwner();
  const discardedId = await seedVisit(epoch + 20000000);
  await guest.deleteVisit(discardedId, randomUUID(), epoch + 20500000);
  const guestQueue = () => database!.prepare(
    "SELECT * FROM outbox WHERE owner_id='guest' ORDER BY rowid",
  ).all();
  const retainedQueue = guestQueue();
  assert.equal(retainedQueue.length, 2);
  const visibleId = await seedVisit(epoch + 21000000);
  assert.deepEqual(await guest.guestRecordCounts(), { visits: 1, photos: 0 });
  session = accountC;
  repository = await repositoryForOwner(sessionOwner(accountC));
  await repository.activateOwner();
  await repository.importGuestRecords();
  clock = epoch + 22000000;
  const imported = await visitBackup.run(false);
  const discardedChanges = await backend.db.get(
    "SELECT COUNT(*) AS count FROM visit_changes WHERE user_id=? AND visit_id=?",
    [accountC.user.id, discardedId],
  );
  assert.equal(discardedChanges.count, 0, "Deleted guest visit reached the server");
  assert.equal(imported.acknowledged, 1);
  assert.ok(await backend.db.get("SELECT 1 FROM visits WHERE user_id=? AND id=?",
    [accountC.user.id, visibleId]));
  assert.deepEqual(guestQueue(), retainedQueue);
  console.log("PASS: guest import with automatic visit backup off/on, GPS revisits, development isolation, repeated restore and retained local attachment");

  // AT-18/19/20: the only available photo backup predates the deletion.
  const port = (server.address() as { port: number }).port;
  const stopForSnapshot = async () => {
    await new Promise<void>((resolve, reject) =>
      server!.close(error => error ? reject(error) : resolve()));
    server = undefined;
    await backend!.close();
    backend = undefined;
  };
  await stopForSnapshot();
  const earlier = join(directory, "before-delete");
  await snapshots.backup(originalStorage, earlier);
  server = await startBackend(originalStorage, port);
  const loginAgain = () => auth.signIn(apiUrl, emptyAccount.user.email, "synthetic-guest-import-password");
  const importedOwner = sessionOwner(emptyAccount);
  let sourceLogin = await loginAgain();
  restoreSession = await loginAgain();
  assert.equal(sessionOwner(restoreSession), importedOwner);
  await restoredRepository().activateOwner();
  const source = await repositoryForOwner(importedOwner);
  await source.activateOwner();
  const beforeDelete = await source.snapshot(false);
  const [region] = groupRegionHistory(beforeDelete.visits, beforeDelete.photos);
  assert.equal(region.visits.length, 2);
  const [removed, remainingVisit] = region.visits;
  const removedPhoto = beforeDelete.photos.find(p => p.visitId === removed.id)!;
  const retainedPhoto = beforeDelete.photos.find(p => p.visitId === remainingVisit.id)!;
  const keepFile = join(restoreFiles, retainedPhoto.uri.split("/").at(-1)!);
  assert.deepEqual(await readFile(keepFile), png);
  const deleteId = randomUUID();
  await restoredRepository().deleteVisit(removed.id, deleteId, clock, [removedPhoto.id]);
  const beforeAck = await countServer("visit_sync_operations");
  const statuses: number[] = [];
  const resendDeletion = () => new VisitBackupCoordinator(
    () => restoreSession, async () => restoredRepository(),
    new VisitSyncClient(async (url, init) => {
      const response = await fetch(url, init);
      statuses.push(response.status);
      if (statuses.length === 1) {
        await response.body?.cancel();
        throw new Error("synthetic deletion response loss");
      }
      return response;
    }, true), () => clock,
  ).run(true);
  assert.equal((await resendDeletion()).acknowledged, 0);
  assert.deepEqual(statuses, [200]);
  assert.equal(await countServer("visit_sync_operations"), beforeAck + 1);
  const changesAfterDeletion = await countServer("visit_changes");
  const queuedDeleteIds = async () => (await restoredRepository().pendingVisitOperations()).map(op => op.id);
  assert.deepEqual(await queuedDeleteIds(), [deleteId]);
  restoreDatabase.close();
  restoreDatabase = new DatabaseSync(restorePath);

  // Lose the reply, then recover media without reverting the deletion or receipt.
  await stopForSnapshot();
  const offlineCopy = join(directory, "snapshot");
  const replacement = join(directory, "replacement");
  const inventory = await snapshots.backup(originalStorage, offlineCopy);
  assert.deepEqual(await snapshots.restoreFiles(earlier, originalStorage.dbPath, replacement), inventory);
  // Preserve the API origin (part of the owner key), but rotate the test secret
  // so both independent clients must authenticate again.
  server = await startBackend(snapshots.storage(replacement), port);
  const initialDownloads = restoreDownloads;
  const pullSource = () => restore(() => source, () => sourceLogin).run(consent(sourceLogin));
  assert.match((await pullSource()).message, /다시 로그인/);
  assert.deepEqual(await source.snapshot(false), beforeDelete);
  assert.equal((await resendDeletion()).acknowledged, 0);
  assert.deepEqual(statuses, [200, 401]);
  assert.deepEqual(await queuedDeleteIds(), [deleteId]);
  restoreSession = await loginAgain();
  assert.equal((await resendDeletion()).acknowledged, 1);
  assert.deepEqual(statuses, [200, 401, 200]);
  assert.deepEqual(await queuedDeleteIds(), []);
  assert.equal(await countServer("visit_sync_operations"), beforeAck + 1);
  assert.equal(await countServer("visit_changes"), changesAfterDeletion);
  sourceLogin = await loginAgain();
  assert.equal(sessionOwner(sourceLogin), importedOwner);
  for (const run of [pullSource, () => restore().run(consent(restoreSession)), pullSource]) {
    const result = await run();
    assert.equal(result.paused, false);
    assert.equal(result.pending, 0);
    assert.equal(result.downloaded, 0);
    assert.match(result.message, /서버의 방문과 이전 다운로드/);
  }
  for (const repo of [source, restoredRepository()]) {
    const visible = await repo.snapshot(false);
    assert.deepEqual(visible.visits.map(v => v.id), [remainingVisit.id]);
    assert.deepEqual(visible.photos.map(p => [p.id, p.visitId]), [[retainedPhoto.id, remainingVisit.id]]);
    assert.equal(visible.pending, 0);
    assert.equal((await repo.restoration.state()).pendingVisits, 0);
    assert.equal((await repo.restoration.state()).pendingPhotos, 0);
  }
  assert.equal(restoreDownloads, initialDownloads);
  assert.deepEqual(await readFile(keepFile), png);
  for (const [id, status] of [[removedPhoto.id, 404], [retainedPhoto.id, 200]] as const) {
    for (const variant of ["original", "thumbnail"]) {
      const response = await fetch(`${apiUrl}/api/visit-photos/${id}/${variant}`, {
        headers: { Authorization: `Bearer ${sourceLogin.token}` },
      });
      assert.equal(response.status, status);
      if (status === 404) await response.body?.cancel();
      else {
        const image = Buffer.from(await response.arrayBuffer());
        if (variant === "original") assert.deepEqual(image, png);
        else assert.equal((await sharp(image).metadata()).format, "jpeg");
      }
    }
  }
  console.log("PASS: two logins, pre-deletion media with current DB, lost deletion ACK, reauthentication, duplicate-free replay and surviving photo");
  assert.deepEqual(accountRows(sessionOwner(accountA)), originalA);
  assert.deepEqual(restoreDatabase.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(loads, disposals);
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(
    (
      database.prepare("PRAGMA integrity_check").get() as {
        integrity_check: string;
      }
    ).integrity_check,
    "ok",
  );
  console.log(
    "PASS: synthetic photo HTTP sync, visit-first ordering, lost-response/DB-reopen replay, atomic local ACK, file/fingerprint preservation, unsupported/missing files, changed bytes, same-UUID cross-owner upload/reopen/ACK/download-byte isolation and deleted-parent protection, fresh-device restoration, persisted download retry, empty/missing completed-file repair, atomic relink rollback, same-account independent-device restore without reupload, remote deletion versus unsent-photo preservation/known deletion skipped before file read/unknown deletion 409/reopen, and empty third-device tombstone without fake visit/download",
  );
} finally {
  try {
    deadlineServer?.closeAllConnections();
    for (const listener of [deadlineServer, server])
      if (listener)
        await new Promise<void>((resolve, reject) =>
          listener.close((error) => (error ? reject(error) : resolve())),
        );
  } finally {
    try {
      restoreDatabase?.close();
      database?.close();
    } finally {
      try {
        if (backend) await backend.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}
