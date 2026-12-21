import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServer, type Server } from "node:http";
import { advanceDwell } from "../travel_visit_tracker/src/domain/dwell.ts";
import { groupRegionHistory } from "../travel_visit_tracker/src/domain/regionHistory.ts";
import { RestoreCoordinator } from "../travel_visit_tracker/src/services/restore.ts";
import { RestoreClient } from "../travel_visit_tracker/src/services/restoreSync.ts";
import {
  AuthClient,
  sessionOwner,
  type Session,
} from "../travel_visit_tracker/src/services/authClient.ts";
import {
  VisitConnectionError,
  VisitSyncClient,
  VisitSyncRunner,
} from "../travel_visit_tracker/src/services/visitSync.ts";
import { VisitBackupCoordinator } from "../travel_visit_tracker/src/services/visitBackup.ts";
import {
  Repository,
  type SqlConnection,
} from "../travel_visit_tracker/src/storage/repository.ts";

const require = createRequire(new URL("../backend/server.js", import.meta.url));
const { createBackend } = require("./src/app.js");
const directory = await mkdtemp(join(tmpdir(), "trip-painting-sync-check-"));
let backend: Awaited<ReturnType<typeof createBackend>>,
  server: Server | undefined,
  deadlineServer: Server | undefined,
  db: DatabaseSync | undefined;
function adapter(database: DatabaseSync): SqlConnection {
  return {
    exec: async (sql) => {
      database.exec(sql);
    },
    run: async (sql, ...args) => ({
      changes: Number(database.prepare(sql).run(...args).changes),
    }),
    first: async <T,>(sql: string, ...args: (string | number | null)[]) =>
      (database.prepare(sql).get(...args) as T | undefined) ?? null,
    all: async <T,>(sql: string, ...args: (string | number | null)[]) =>
      database.prepare(sql).all(...args) as T[],
  };
}
try {
  backend = await createBackend({
    jwtSecret: randomBytes(32).toString("hex"),
    dbPath: join(directory, "server.sqlite"),
    uploadsDir: join(directory, "uploads"),
    logging: false,
  });
  server = await new Promise<Server>((resolve) => {
    const listener = backend.app.listen(0, "127.0.0.1", () =>
      resolve(listener),
    );
  });
  const apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = new AuthClient();
  const a = await auth.signIn(
    apiUrl,
    "a@example.test",
    "synthetic-password-123",
    "Synthetic A",
  );
  const b = await auth.signIn(
    apiUrl,
    "b@example.test",
    "synthetic-password-456",
    "Synthetic B",
  );
  let session: Session | null = a;
  const mobilePath = join(directory, "mobile.sqlite");
  db = new DatabaseSync(mobilePath);
  let connection = adapter(db);
  let repository = new Repository(connection, sessionOwner(a));
  const regionId = "gb:synthetic-test-region";
  await repository.initialize({ id: "synthetic", version: "test", count: 1 }, [
    { id: regionId, name: "합성 지역" },
  ]);
  await repository.activateOwner();
  await repository.setRecording(true);
  const visitId = randomUUID(),
    sessionId = randomUUID(),
    epoch = 1700000000000.25;
  for (let offset = 0; offset <= 300000; offset += 60000) {
    await repository.processObservation(
      (previous) =>
        advanceDwell(
          previous,
          {
            longitude: 127,
            latitude: 37,
            accuracy: 10,
            timestamp: epoch + offset,
            regionId,
            boundaryDistanceM: 100,
          },
          epoch + offset,
          () => sessionId,
        ),
      () => visitId,
    );
  }
  await repository.addPhoto({
    id: randomUUID(),
    visitId,
    uri: "file:///synthetic-photo.jpg",
    createdAt: epoch,
  });
  const lostResponse: typeof fetch = async (input, options) => {
    const response = await fetch(input, options);
    assert.equal(response.status, 200);
    throw new Error("synthetic response loss after server commit");
  };
  const runner = (send: typeof fetch = fetch) =>
    new VisitSyncRunner(
      () => session,
      async (owner) => new Repository(connection, owner),
      new VisitSyncClient(send, true),
    );
  const before = await repository.pendingVisitOperations();
  await assert.rejects(runner(lostResponse).run(), VisitConnectionError);
  assert.equal((await repository.snapshot(false)).pending, 2);
  assert.equal(
    (await backend.db.get("SELECT COUNT(*) AS count FROM visits")).count,
    1,
  );
  db.close();
  db = new DatabaseSync(mobilePath);
  connection = adapter(db);
  repository = new Repository(connection, sessionOwner(a));
  assert.deepEqual(
    (await repository.pendingVisitOperations()).map((operation) => ({
      ...operation,
    })),
    before.map((op) => ({ ...op, attempts: 1 })),
  );
  assert.deepEqual(await runner().run(), {
    sent: 1,
    acknowledged: 1,
    paused: false,
  });
  const saved = await repository.snapshot(false);
  assert.equal(saved.pending, 1); // Photo work has its own future upload flow.
  assert.equal(saved.photos[0].uri, "file:///synthetic-photo.jpg");
  assert.equal(saved.visits[0].startedAt, epoch);
  assert.equal(
    (await backend.db.get("SELECT COUNT(*) AS count FROM visits")).count,
    1,
  );
  await repository.deleteVisit(visitId, randomUUID(), epoch + 400000);
  const switchingResponse: typeof fetch = async (input, options) => {
    const response = await fetch(input, options);
    session = b;
    await new Repository(connection, sessionOwner(b)).activateOwner();
    return response;
  };
  assert.deepEqual(await runner(switchingResponse).run(), {
    sent: 1,
    acknowledged: 0,
    paused: true,
  });
  assert.equal((await repository.snapshot(false)).pending, 1);
  assert.equal(
    (await new Repository(connection, sessionOwner(b)).snapshot(false)).pending,
    0,
  );
  const read = async (account: Session) => {
    const response = await fetch(`${apiUrl}/api/visits`, {
      headers: { Authorization: `Bearer ${account.token}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual((await read(b)).visits, []);
  session = a;
  await repository.activateOwner();
  assert.deepEqual(await runner().run(), {
    sent: 1,
    acknowledged: 1,
    paused: false,
  });
  assert.equal((await read(a)).visits[0].deletedAt, epoch + 400000);
  assert.equal((await repository.snapshot(false)).pending, 0);
  console.log(
    "PASS: synthetic HTTP visit sync, lost-response replay after DB reopening, photo preservation, late ACK account isolation and tombstone replay",
  );

  const c = await auth.signIn(
    apiUrl,
    "coordinator@example.test",
    "synthetic-coordinator-password-789",
    "Synthetic Coordinator",
  );
  session = c;
  repository = new Repository(connection, sessionOwner(c));
  await repository.activateOwner();
  const confirmSyntheticVisit = async (startedAt: number, target = repository) => {
    const id = randomUUID(),
      candidateId = randomUUID();
    await target.setRecording(true);
    for (let offset = 0; offset <= 300000; offset += 60000) {
      await target.processObservation(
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
    }
    return id;
  };

  // Two clients can record the same region before either has seen the other's visit.
  // Arrival order must not determine which visit the region card displays first.
  const owner = sessionOwner(b);
  assert.ok(b.token);
  const consent = { ownerId: owner, token: b.token };
  const devices = ["early", "late"].map((name) => join(directory, name + ".sqlite"));
  const openDevice = async (path: string) => {
    const database = new DatabaseSync(path);
    const repo = new Repository(adapter(database), owner);
    try {
      await repo.initialize({ id: "synthetic", version: "test", count: 1 }, [
        { id: regionId, name: "합성 지역" },
      ]);
      if ((await repo.activeOwner()) !== owner) await repo.activateOwner();
      const current = async (requested: string) => {
        assert.equal(requested, owner);
        return repo;
      };
      const sync = (send: typeof fetch = fetch) =>
        new VisitSyncRunner(() => b, current, new VisitSyncClient(send, true)).run();
      const noPhoto = async (): Promise<never> => {
        throw Error("A visit-only restore must not touch photo files");
      };
      const restore = new RestoreCoordinator(
        () => b, current, new RestoreClient(fetch, true), noPhoto, noPhoto,
      );
      const check = async (ids: string[]) => {
        const result = await restore.run(consent);
        assert.equal(result.ownerId, owner);
        assert.equal(result.pending, 0);
        assert.equal(result.paused, false);
        const snapshot = await repo.snapshot(false);
        const cards = groupRegionHistory(snapshot.visits, snapshot.photos);
        assert.equal(cards.length, 1);
        assert.equal(cards[0].regionId, regionId);
        assert.deepEqual(cards[0].visits.map((v) => v.id), ids);
        assert.equal(snapshot.pending, 0);
        assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
      };
      return { repo, sync, check, close: () => database.close() };
    } catch (error) {
      database.close();
      throw error;
    }
  };
  const early = await openDevice(devices[0]);
  try {
    const late = await openDevice(devices[1]);
    const earlierId = await confirmSyntheticVisit(epoch, early.repo);
    let laterId: string;
    try {
      laterId = await confirmSyntheticVisit(epoch + 86400000, late.repo);
      assert.equal((await late.sync()).acknowledged, 1);
      assert.equal((await early.sync()).acknowledged, 1);
      await early.check([laterId, earlierId]);
      await late.check([laterId, earlierId]);
      await early.repo.deleteVisit(laterId, randomUUID(), epoch + 87000000, []);
      await assert.rejects(early.sync(lostResponse), VisitConnectionError);
      assert.equal((await early.repo.visitBackupState()).pendingVisits, 1);
      await late.check([earlierId]);
    } finally {
      late.close();
    }
    assert.equal((await early.sync()).acknowledged, 1);
    await early.check([earlierId]);
    const reopened = await openDevice(devices[1]);
    try {
      await reopened.check([earlierId]);
      const remote = (await read(b)).visits;
      assert.equal(remote.length, 2);
      assert.equal(remote.find((v: { id: string }) => v.id === laterId).deletedAt, epoch + 87000000);
    } finally {
      reopened.close();
    }
  } finally {
    early.close();
  }
  console.log("PASS: two SQLite clients, one region card, reverse-order revisits, lost delete ACK, replay and reopen");

  const firstBackupVisit = await confirmSyntheticVisit(epoch + 1000000);
  const coordinatorPhoto = {
    id: randomUUID(),
    visitId: firstBackupVisit,
    uri: "file:///synthetic-coordinator-photo.jpg",
    createdAt: epoch + 1400000,
  };
  await repository.addPhoto(coordinatorPhoto);
  const readPhotoWork = () =>
    connection.all(
      "SELECT * FROM outbox WHERE owner_id=? AND entity_type='photo' ORDER BY id",
      sessionOwner(c),
    );
  const originalPhotoWork = await readPhotoWork();
  let clock = epoch + 1500000;
  const coordinator = (send: typeof fetch = fetch) =>
    new VisitBackupCoordinator(
      () => session,
      async (owner) => new Repository(connection, owner),
      new VisitSyncClient(send, true),
      () => clock,
    );
  assert.equal((await repository.visitBackupState()).autoEnabled, false);
  const manualBackup = await coordinator().run(true);
  assert.equal(manualBackup.acknowledged, 1);
  assert.equal(manualBackup.paused, false);
  assert.deepEqual(await repository.visitBackupState(), {
    autoEnabled: false,
    pendingVisits: 0,
    pendingPhotos: 1,
    lastSuccessAt: clock,
    nextAttemptAt: null,
    connectionCheckAt: null,
    pauseReason: null,
  });
  assert.deepEqual(
    (await repository.snapshot(false)).photos.map((photo) => ({ ...photo })),
    [coordinatorPhoto],
  );
  assert.deepEqual(await readPhotoWork(), originalPhotoWork);
  const firstSuccessAt = clock;
  clock += 10000;
  assert.equal((await coordinator().run(true)).skipped, true);
  assert.equal(
    (await repository.visitBackupState()).lastSuccessAt,
    firstSuccessAt,
  );

  const retryVisit = await confirmSyntheticVisit(epoch + 2000000);
  await repository.setVisitBackupEnabled(true);
  const queuedBeforeLoss = await repository.pendingVisitOperations();
  assert.equal(queuedBeforeLoss.length, 1);
  assert.equal(queuedBeforeLoss[0].entityId, retryVisit);
  const losingTransport: typeof fetch = async (input, options) => {
    const response = await fetch(input, options);
    assert.equal(response.status, 200);
    assert.deepEqual(
      (await response.json()).acknowledgedIds,
      queuedBeforeLoss.map((op) => op.id),
    );
    assert.equal(
      (
        await backend.db.get(
          "SELECT COUNT(*) AS count FROM visits WHERE user_id=? AND id=?",
          c.user.id,
          retryVisit,
        )
      ).count,
      1,
    );
    throw new Error(
      "synthetic coordinator response loss after committed HTTP acknowledgement",
    );
  };
  const lostBackup = await coordinator(losingTransport).run();
  assert.equal(lostBackup.acknowledged, 0);
  assert.equal(lostBackup.paused, false);
  assert.ok(
    lostBackup.message &&
      !lostBackup.message.includes("synthetic coordinator response loss"),
  );
  const scheduledAt = clock + 30000;
  assert.deepEqual(await repository.visitBackupState(), {
    autoEnabled: true,
    pendingVisits: 1,
    pendingPhotos: 1,
    lastSuccessAt: firstSuccessAt,
    nextAttemptAt: scheduledAt,
    connectionCheckAt: scheduledAt,
    pauseReason: null,
  });
  db.close();
  db = new DatabaseSync(mobilePath);
  connection = adapter(db);
  repository = new Repository(connection, sessionOwner(c));
  assert.equal(
    (await repository.visitBackupState()).nextAttemptAt,
    scheduledAt,
  );
  assert.deepEqual(
    (await repository.pendingVisitOperations()).map((operation) => ({
      ...operation,
    })),
    queuedBeforeLoss.map((operation) => ({ ...operation, attempts: 1 })),
  );
  let retryRequests = 0;
  const retryTransport: typeof fetch = async (input, options) => {
    retryRequests++;
    const operations = JSON.parse(options!.body as string).operations;
    assert.deepEqual(
      operations.map((operation: { id: string }) => operation.id),
      queuedBeforeLoss.map((op) => op.id),
    );
    return fetch(input, options);
  };
  const resumedBackup = coordinator(retryTransport);
  assert.equal((await resumedBackup.run()).skipped, true);
  assert.equal(retryRequests, 0);
  clock = scheduledAt;
  assert.equal((await resumedBackup.run()).acknowledged, 1);
  assert.equal(retryRequests, 1);
  assert.deepEqual(await repository.visitBackupState(), {
    autoEnabled: true,
    pendingVisits: 0,
    pendingPhotos: 1,
    lastSuccessAt: clock,
    nextAttemptAt: null,
    connectionCheckAt: null,
    pauseReason: null,
  });
  assert.deepEqual(
    (await repository.snapshot(false)).photos.map((photo) => ({ ...photo })),
    [coordinatorPhoto],
  );
  assert.deepEqual(await readPhotoWork(), originalPhotoWork);
  assert.equal(
    (
      await backend.db.get(
        "SELECT COUNT(*) AS count FROM visits WHERE user_id=?",
        c.user.id,
      )
    ).count,
    2,
  );
  assert.equal(
    (
      await backend.db.get(
        "SELECT COUNT(*) AS count FROM visit_sync_operations WHERE user_id=?",
        c.user.id,
      )
    ).count,
    2,
  );
  assert.equal((await read(c)).visits.length, 2);
  console.log(
    "PASS: visit backup coordinator over temporary mobile/server SQLite and HTTP, manual opt-in bypass, photo queue/URI preservation, acknowledged-only success time, persisted retry after response loss, reopened delay skip and same-UUID replay without duplicate visits or receipts",
  );

  await confirmSyntheticVisit(epoch + 3000000);
  const recoveryWork = await repository.pendingVisitOperations();
  let unavailable = true;
  const recoveryCalls: { path: string; authorized: boolean; operationIds: string[] }[] = [];
  const recoveringTransport: typeof fetch = async (input, options) => {
    const requestPath = new URL(String(input)).pathname;
    const operations = options?.body ? JSON.parse(options.body as string).operations : [];
    recoveryCalls.push({
      path: requestPath,
      authorized: new Headers(options?.headers).has("Authorization"),
      operationIds: operations.map((operation: { id: string }) => operation.id),
    });
    if (unavailable) throw new TypeError("synthetic connection unavailable");
    return fetch(input, options);
  };
  clock = epoch + 3500000;
  const recovering = coordinator(recoveringTransport);
  assert.equal((await recovering.run()).acknowledged, 0);
  clock += 30000;
  assert.equal((await recovering.run()).acknowledged, 0);
  const waitingForConnection = await repository.visitBackupState();
  assert.equal(waitingForConnection.nextAttemptAt, clock + 60000);
  assert.equal(waitingForConnection.connectionCheckAt, clock + 30000);
  db.close();
  db = new DatabaseSync(mobilePath);
  connection = adapter(db);
  repository = new Repository(connection, sessionOwner(c));
  assert.deepEqual(await repository.visitBackupState(), waitingForConnection);
  const recoveredAfterReopen = coordinator(recoveringTransport);
  clock = waitingForConnection.connectionCheckAt! - 1;
  assert.equal((await recoveredAfterReopen.run()).skipped, true);
  assert.equal(recoveryCalls.length, 2);
  unavailable = false;
  clock++;
  assert.ok(clock < waitingForConnection.nextAttemptAt!);
  assert.equal((await recoveredAfterReopen.run()).acknowledged, 1);
  assert.deepEqual(recoveryCalls.map((call) => call.path), [
    "/api/visits/sync", "/api/visits/sync", "/health", "/api/visits/sync",
  ]);
  assert.equal(recoveryCalls[2].authorized, false);
  assert.deepEqual(recoveryCalls[2].operationIds, []);
  assert.deepEqual(recoveryCalls[3].operationIds, recoveryWork.map((operation) => operation.id));
  assert.deepEqual(await repository.visitBackupState(), {
    autoEnabled: true, pendingVisits: 0, pendingPhotos: 1, lastSuccessAt: clock,
    nextAttemptAt: null, connectionCheckAt: null, pauseReason: null,
  });
  assert.deepEqual(await readPhotoWork(), originalPhotoWork);
  assert.equal((await read(c)).visits.length, 3);
  assert.equal((await backend.db.get("SELECT COUNT(*) AS count FROM visit_sync_operations WHERE user_id=?", c.user.id)).count, 3);
  console.log("PASS: foreground connection recovery over real temporary HTTP and SQLite, persisted health-check timing after reopen, credential-free health probe and same-UUID retry before the longer delay, photo work preserved");

  await confirmSyntheticVisit(epoch + 4000000);
  const deadlineWork = await repository.pendingVisitOperations();
  const deadlineSnapshot = await repository.snapshot(false);
  const heldBodies = new Map<string, Uint8Array>();
  const releaseResponses: (() => void)[] = [];
  const prefixes: { path: string; sent: number }[] = [];
  deadlineServer = await new Promise<Server>((resolve, reject) => {
    const listener = createServer((request, response) => {
      const bytes = heldBodies.get(request.url!);
      if (!bytes) { response.writeHead(404).end(); return; }
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": bytes.length });
      response.write(bytes.slice(0, 16));
      prefixes.push({ path: request.url!, sent: 16 });
      releaseResponses.push(() => response.end(bytes.slice(16)));
    });
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const deadlineOrigin = `http://127.0.0.1:${(deadlineServer.address() as { port: number }).port}`;
  let holdVisit = true, holdHealth = true, failBeforeCommit = true;
  const visitBodies: string[] = [];
  const deadlineTransport: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/visits/sync" && failBeforeCommit) {
      failBeforeCommit = false;
      throw new TypeError("synthetic initial network failure");
    }
    if (path === "/api/visits/sync") visitBodies.push(options!.body as string);
    const committed = await fetch(input, options);
    const hold = (path === "/health" && holdHealth) || (path === "/api/visits/sync" && holdVisit);
    if (!hold) return committed;
    assert.equal(committed.status, 200);
    heldBodies.set(path, new Uint8Array(await committed.arrayBuffer()));
    if (path === "/health") holdHealth = false;
    else holdVisit = false;
    // Forward an actual committed backend response through a partial HTTP body.
    // Omit abort only here to isolate the independent whole-request deadline.
    return fetch(deadlineOrigin + path);
  };
  clock += 1000;
  const deadlineBackup = coordinator(deadlineTransport);
  const previousSuccessAt = (await repository.visitBackupState()).lastSuccessAt;
  assert.equal((await deadlineBackup.run(true)).acknowledged, 0);
  clock += 1000;
  const visitStarted = performance.now();
  const timedOut = await deadlineBackup.run(true);
  const visitElapsed = performance.now() - visitStarted;
  assert.equal(timedOut.acknowledged, 0);
  assert.ok(timedOut.message?.includes("보관"));
  assert.ok(visitElapsed >= 9900 && visitElapsed < 15000);
  const workAfterDeadline = await repository.pendingVisitOperations();
  assert.deepEqual(workAfterDeadline.map((item) => ({ ...item })), deadlineWork.map((item) => ({ ...item, attempts: item.attempts + 2 })));
  assert.deepEqual(await repository.snapshot(false), deadlineSnapshot);
  assert.deepEqual(await readPhotoWork(), originalPhotoWork);
  const stateAfterDeadline = await repository.visitBackupState();
  assert.equal(stateAfterDeadline.lastSuccessAt, previousSuccessAt);
  assert.equal(stateAfterDeadline.nextAttemptAt, clock + 60000);

  clock = stateAfterDeadline.connectionCheckAt!;
  const healthStarted = performance.now();
  assert.equal((await deadlineBackup.run()).skipped, true);
  const healthElapsed = performance.now() - healthStarted;
  assert.ok(healthElapsed >= 2900 && healthElapsed < 8000);
  assert.deepEqual(await repository.pendingVisitOperations(), workAfterDeadline);
  const stateAfterHealth = await repository.visitBackupState();
  assert.equal(stateAfterHealth.nextAttemptAt, stateAfterDeadline.nextAttemptAt);
  assert.equal(stateAfterHealth.lastSuccessAt, stateAfterDeadline.lastSuccessAt);
  assert.deepEqual(prefixes, [
    { path: "/api/visits/sync", sent: 16 }, { path: "/health", sent: 16 },
  ]);
  releaseResponses.forEach((release) => release());
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await repository.pendingVisitOperations(), workAfterDeadline);
  assert.deepEqual(await repository.visitBackupState(), stateAfterHealth);
  db.close();
  db = new DatabaseSync(mobilePath);
  connection = adapter(db);
  repository = new Repository(connection, sessionOwner(c));
  assert.deepEqual(await repository.pendingVisitOperations(), workAfterDeadline);
  assert.deepEqual(await repository.visitBackupState(), stateAfterHealth);
  assert.deepEqual(await repository.snapshot(false), deadlineSnapshot);
  assert.equal((await coordinator(deadlineTransport).run(true)).acknowledged, 1);
  assert.equal(visitBodies.length, 2);
  assert.equal(visitBodies[0], visitBodies[1]);
  assert.deepEqual(await readPhotoWork(), originalPhotoWork);
  assert.deepEqual((await repository.snapshot(false)).photos, deadlineSnapshot.photos);
  assert.equal((await backend.db.get("SELECT COUNT(*) AS count FROM visits WHERE user_id=?", c.user.id)).count, 4);
  assert.equal((await backend.db.get("SELECT COUNT(*) AS count FROM visit_sync_operations WHERE user_id=?", c.user.id)).count, 4);
  console.log(`PASS: actual partial HTTP visit ACK/health deadlines (${Math.round(visitElapsed)}ms/${Math.round(healthElapsed)}ms), server commit before lost ACK, unchanged visits/photos/outbox, late-tail rejection, SQLite reopen and identical-operation retry without duplicate visits or receipts`);

} finally {
  deadlineServer?.closeAllConnections();
  if (deadlineServer)
    await new Promise<void>((resolve, reject) => deadlineServer!.close((error) => error ? reject(error) : resolve()));
  if (server)
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );
  if (backend) await backend.close();
  db?.close();
  await rm(directory, { recursive: true, force: true });
}
