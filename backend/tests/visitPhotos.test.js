const { it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { createBackend } = require('../src/app');
const snapshot = require('../scripts/storage-snapshot');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const https = require('node:https');
const { startServer } = require('../server');
const { readConfig } = require('../src/config');

let directory,
  backend,
  server,
  base,
  config,
  tokens,
  users,
  parent,
  otherParent,
  png,
  jpeg,
  otherPng;
const epoch = 1700000000000.25;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
function visit(id = randomUUID()) {
  return {
    id,
    entityType: 'visit',
    entityId: id,
    operation: 'upsert',
    payload: {
      id,
      sessionId: randomUUID(),
      regionId: 'gb:synthetic-photo-region',
      startedAt: epoch,
      confirmedAt: epoch + 300000.25,
      source: 'gps',
      deletedAt: null,
    },
  };
}
function metadata(overrides = {}) {
  return {
    id: randomUUID(),
    visitId: parent.entityId,
    operationId: randomUUID(),
    createdAt: String(epoch + 123.5),
    ...overrides,
  };
}
function request(route, { token = tokens[0], method = 'GET', body } = {}) {
  return fetch(base + route, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body instanceof FormData || body === undefined ? body : JSON.stringify(body),
  });
}
const sync = (operations, token = tokens[0]) =>
  request('/api/visits/sync', { token, method: 'POST', body: { operations } });
function removeVisit(id, token = tokens[0], operationId = randomUUID()) {
  return sync(
    [
      {
        id: operationId,
        entityType: 'visit',
        entityId: id,
        operation: 'delete',
        payload: { id, deletedAt: epoch + 500000 },
      },
    ],
    token,
  );
}
function upload(
  value = metadata(),
  {
    token = tokens[0],
    bytes = png,
    type = 'image/png',
    field = 'file',
    extra = [],
    omitFile = false,
  } = {},
) {
  const form = new FormData();
  for (const [key, entry] of Object.entries(value))
    if (entry !== undefined) form.append(key, entry);
  for (const [key, entry] of extra) form.append(key, entry);
  if (!omitFile) form.append(field, new Blob([bytes], { type }), 'synthetic-image');
  return request('/api/visit-photos', { token, method: 'POST', body: form });
}
async function counts() {
  const result = {};
  for (const table of ['visit_photos', 'visit_photo_changes', 'photo_sync_operations'])
    result[table] = (await backend.db.get(`SELECT COUNT(*) AS count FROM ${table}`)).count;
  return result;
}
async function files(root = path.join(directory, 'uploads'), prefix = '') {
  const found = {};
  for (const entry of (await fs.readdir(root, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const relative = prefix + entry.name;
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) Object.assign(found, await files(target, relative + '/'));
    else found[relative] = digest(await fs.readFile(target));
  }
  return found;
}
async function start() {
  backend = await createBackend(config);
  server = await new Promise((resolve) => {
    const listener = backend.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${server.address().port}`;
}
async function stop() {
  if (server) {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server = null;
  }
  if (backend) {
    await backend.close();
    backend = null;
  }
}
function gate() {
  let resolve;
  const promise = new Promise((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('synthetic gate was not reached')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trip-painting-visit-photo-api-'));
  config = {
    jwtSecret: randomBytes(32).toString('hex'),
    dbPath: path.join(directory, 'data.sqlite'),
    uploadsDir: path.join(directory, 'uploads'),
  };
  await start();
  users = [];
  for (const email of ['photo-a@example.test', 'photo-b@example.test']) {
    const user = await backend.db.run(
      'INSERT INTO users(email,password_hash,username) VALUES (?,?,?)',
      [email, 'unused-synthetic-hash', 'Synthetic photo user'],
    );
    users.push(user.lastID);
  }
  tokens = users.map((id) =>
    jwt.sign({ id }, config.jwtSecret, {
      algorithm: 'HS256',
      issuer: 'trip-painting-api',
      audience: 'trip-painting-mobile',
      subject: String(id),
      expiresIn: '5m',
    }),
  );
  parent = visit();
  otherParent = visit();
  assert.equal((await sync([parent, otherParent])).status, 200);
  const image = (background) => sharp({ create: { width: 8, height: 6, channels: 3, background } });
  png = await image('#118866').png().toBuffer();
  jpeg = await image('#cc6644').jpeg({ quality: 87 }).toBuffer();
  otherPng = await image('#2244aa').png().toBuffer();
});
afterEach(async () => {
  await stop();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

it('authenticates before accepting photos or listing private metadata', async () => {
  assert.equal((await upload(metadata(), { token: null })).status, 401);
  assert.equal((await request('/api/visit-photos', { token: null })).status, 401);
  assert.equal(
    (
      await request(`/api/visit-photos/${randomUUID()}/original`, {
        token: null,
      })
    ).status,
    401,
  );
  assert.deepEqual(await files(), {});
  assert.deepEqual(await counts(), {
    visit_photos: 0,
    visit_photo_changes: 0,
    photo_sync_operations: 0,
  });
});

for (const format of ['png', 'jpeg'])
  it(`preserves exact ${format.toUpperCase()} bytes, hash and fractional time with a separately decoded thumbnail`, async () => {
    const value = metadata();
    const bytes = format === 'png' ? png : jpeg;
    const type = `image/${format}`;
    const response = await upload(value, { bytes, type });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.acknowledgedId, value.operationId);
    assert.deepEqual(
      {
        id: result.photo.id,
        visitId: result.photo.visitId,
        createdAt: result.photo.createdAt,
        sha256: result.photo.sha256,
        byteLength: result.photo.byteLength,
        mimeType: result.photo.mimeType,
      },
      {
        id: value.id,
        visitId: value.visitId,
        createdAt: Number(value.createdAt),
        sha256: digest(bytes),
        byteLength: bytes.length,
        mimeType: type,
      },
    );
    assert.equal(Number.isSafeInteger(result.photo.revision) && result.photo.revision > 0, true);
    assert.equal(result.photo.originalPath, `/api/visit-photos/${value.id}/original`);
    assert.equal(result.photo.thumbnailPath, `/api/visit-photos/${value.id}/thumbnail`);
    for (const route of [result.photo.originalPath, result.photo.thumbnailPath]) {
      assert.equal((await request(route, { token: null })).status, 401);
      assert.equal((await request(route, { token: tokens[1] })).status, 404);
      const own = await request(route);
      assert.equal(own.status, 200);
      assert.equal(own.headers.get('cache-control'), 'private, no-store');
      assert.equal(own.headers.get('x-content-type-options'), 'nosniff');
      const received = Buffer.from(await own.arrayBuffer());
      const decoded = await sharp(received).metadata();
      if (route === result.photo.originalPath) {
        assert.deepEqual(received, bytes);
        assert.equal(own.headers.get('content-type').split(';')[0], type);
        assert.equal(decoded.format, format);
      } else {
        assert.equal(decoded.format, 'jpeg');
        assert.equal(decoded.width > 0 && decoded.width <= 200, true);
        assert.equal(decoded.height > 0 && decoded.height <= 200, true);
        const pixels = await sharp(received).raw().toBuffer({ resolveWithObject: true });
        assert.equal(
          pixels.data.length,
          pixels.info.width * pixels.info.height * pixels.info.channels,
        );
      }
    }
    const row = await backend.db.get(
      'SELECT filename,thumbnail_filename FROM visit_photos WHERE user_id=? AND id=?',
      [users[0], value.id],
    );
    assert.equal((await request('/uploads/' + row.filename, { token: null })).status, 401);
    assert.equal((await request('/uploads/' + row.filename, { token: tokens[0] })).status, 404);
    assert.equal(
      (
        await request('/uploads/thumbnails/' + row.thumbnail_filename, {
          token: tokens[0],
        })
      ).status,
      404,
    );
  });

it('serializes simultaneous duplicate operations without duplicate files or receipts', async () => {
  const value = metadata();
  const responses = await Promise.all([upload(value), upload(value)]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200],
  );
  assert.deepEqual(await responses[0].json(), await responses[1].json());
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
  assert.equal(Object.keys(await files()).length, 2);
});

it('replays a stored operation after discarding its unread HTTP response', async () => {
  const value = metadata();
  const ignored = await upload(value);
  assert.equal(ignored.status, 200);
  await ignored.body.cancel();
  const before = await files();
  const response = await upload(value);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).acknowledgedId, value.operationId);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
  assert.deepEqual(await files(), before);
});

async function storedPair(value, owner = users[0]) {
  const row = await backend.db.get(
    'SELECT filename,thumbnail_filename FROM visit_photos WHERE user_id=? AND id=?',
    [owner, value.id],
  );
  return {
    original: path.join(config.uploadsDir, row.filename),
    thumbnail: path.join(config.uploadsDir, 'thumbnails', row.thumbnail_filename),
  };
}

it('repairs a missing original on replay after a lost response without adding a revision', async () => {
  const value = metadata();
  const ignored = await upload(value);
  assert.equal(ignored.status, 200);
  await ignored.body.cancel();
  const before = await storedPair(value);
  const route = '/api/visit-photos/' + value.id + '/original';
  await fs.rename(before.original, path.join(directory, 'isolated.png'));
  assert.equal((await request(route)).status, 404);
  assert.equal((await upload(value, { bytes: otherPng })).status, 409);
  assert.deepEqual(await storedPair(value), before);
  const responses = await Promise.all([upload(value), upload(value)]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).acknowledgedId, value.operationId);
  }
  const original = await request(route);
  assert.equal(original.status, 200);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), png);
  const after = await storedPair(value);
  assert.notEqual(after.original, before.original);
  assert.equal(after.thumbnail, before.thumbnail);
  assert.equal(Object.keys(await files()).length, 2);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

it('repairs damaged photo bytes under fresh names only after a matching retry commits', async () => {
  const value = metadata();
  const { photo } = await (await upload(value)).json();
  const before = await storedPair(value);
  const broken = Buffer.from(png);
  broken[broken.length - 1] ^= 1;
  await fs.writeFile(before.original, broken);
  await fs.rename(before.thumbnail, path.join(directory, 'isolated.jpg'));
  const damaged = await files();
  const retry = { ...value, operationId: randomUUID() };
  await backend.db.exec(
    "CREATE TRIGGER fail_repair BEFORE INSERT ON photo_sync_operations BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END;",
  );
  assert.equal((await upload(retry)).status, 500);
  assert.deepEqual(await storedPair(value), before);
  assert.deepEqual(await files(), damaged);
  await backend.db.exec('DROP TRIGGER fail_repair');
  assert.deepEqual(await (await upload(retry)).json(), { acknowledgedId: retry.operationId, photo });
  const after = await storedPair(value);
  assert.notEqual(after.original, before.original);
  assert.notEqual(after.thumbnail, before.thumbnail);
  assert.deepEqual(await fs.readFile(before.original), broken);
  assert.deepEqual(Buffer.from(await (await request(photo.originalPath)).arrayBuffer()), png);
  assert.deepEqual(
    Buffer.from(await (await request(photo.thumbnailPath)).arrayBuffer()),
    await fs.readFile(path.join(directory, 'isolated.jpg')),
  );
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 2,
  });
});

it('retains metadata, byte hashes and replay receipts after server database close and reopening', async () => {
  const value = metadata();
  const saved = await (await upload(value)).json();
  const before = await files();
  await stop();
  await start();
  const response = await upload(value);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), saved);
  assert.deepEqual(await files(), before);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
  assert.equal((await backend.db.get('PRAGMA user_version')).user_version, 3);
});

it('recovers files from a pre-deletion backup without reverting the current visit history', async () => {
  const photo = metadata();
  const { photo: paths } = await (await upload(photo)).json();
  assert.equal((await sync([parent], tokens[1])).status, 200);
  const otherUpload = await upload(photo, { token: tokens[1], bytes: otherPng });
  assert.equal(otherUpload.status, 200);
  const { photo: otherPhoto } = await otherUpload.json();
  const other = await storedPair(photo, users[1]);
  const otherThumbnail = await fs.readFile(other.thumbnail);
  const listPhotos = async (token) => {
    const response = await request('/api/visit-photos', { token });
    assert.equal(response.status, 200);
    return response.json();
  };
  await stop();
  const earlier = path.join(directory, 'before deletion');
  const current = config;
  const tool = path.join(__dirname, '../scripts/storage-snapshot.js');
  const run = (...args) => execFile(process.execPath, [tool, ...args]);
  await run('backup', current.dbPath, current.uploadsDir, earlier);
  const original = await files(earlier);
  await start();
  assert.equal((await removeVisit(parent.entityId)).status, 200);
  // A deletion can also arrive before the original visit. It has only one change.
  const late = visit();
  const deleteId = randomUUID();
  const replayDelete = () => removeVisit(late.entityId, tokens[0], deleteId);
  assert.equal((await replayDelete()).status, 200);
  assert.equal((await sync([late], tokens[1])).status, 200);
  assert.equal((await sync([visit()])).status, 200);
  const latest = await (await request('/api/visits')).json();
  const otherVisits = await (await request('/api/visits', { token: tokens[1] })).json();
  const otherPhotos = await listPhotos(tokens[1]);
  assert.equal(otherPhoto.id, photo.id);
  assert.equal(otherPhoto.visitId, parent.entityId);
  assert.equal(otherPhoto.createdAt, Number(photo.createdAt));
  assert.equal(otherPhoto.sha256, digest(otherPng));
  assert.equal(otherPhoto.byteLength, otherPng.length);
  assert.equal(otherPhoto.mimeType, 'image/png');
  assert.deepEqual(otherPhotos, { photos: [otherPhoto], cursor: otherPhoto.revision, hasMore: false });
  assert.equal(latest.visits.find((v) => v.id === late.entityId).deletedAt, epoch + 500000);
  assert.equal(otherVisits.visits.find((v) => v.id === late.entityId).deletedAt, null);
  assert.equal(latest.visits.find((v) => v.id === parent.entityId).deletedAt, epoch + 500000);
  await stop();
  const authoritative = await fs.readFile(current.dbPath);
  await fs.rename(current.uploadsDir, path.join(directory, 'offline files'));
  assert.match((await run('verify', earlier)).stdout, /Registered photos: 2/);
  assert.deepEqual(JSON.parse((await run('retention', earlier)).stdout), {
    deletedVisits: 0,
    retainedPhotos: 0,
    originalFiles: 0,
    thumbnailFiles: 0,
  });

  // Keep the change and its receipt, but drop only the first owner's tombstone.
  const incomplete = path.join(directory, 'missing-visit.sqlite');
  await fs.writeFile(incomplete, authoritative);
  const db = new DatabaseSync(incomplete);
  try {
    assert.equal(
      db.prepare('DELETE FROM visits WHERE user_id=? AND id=?').run(users[0], late.entityId).changes,
      1,
    );
  } finally {
    db.close();
  }
  const damaged = await fs.readFile(incomplete);
  const rejected = path.join(directory, 'incomplete recovery');
  await assert.rejects(snapshot.restoreFiles(earlier, incomplete, rejected), /history/);
  await assert.rejects(fs.stat(snapshot.storage(rejected).dbPath), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(incomplete), damaged);

  // Restoring the whole old snapshot would also roll back a confirmed deletion.
  const stale = path.join(directory, 'isolated baseline');
  await snapshot.restore(earlier, stale);
  config = { ...current, ...snapshot.storage(stale) };
  await start();
  assert.equal((await listPhotos(tokens[0])).photos.length, 1);
  for (const route of [paths.originalPath, paths.thumbnailPath])
    assert.equal((await request(route)).status, 200);
  await stop();

  const target = path.join(directory, 'recovered');
  const { stdout } = await run('restore-files', earlier, current.dbPath, target);
  assert.match(stdout, /Registered photos: 2/);
  config = { ...current, ...snapshot.storage(target) };
  assert.deepEqual(await fs.readFile(config.dbPath), authoritative);
  assert.deepEqual(await fs.readFile(current.dbPath), authoritative);
  assert.deepEqual(await files(earlier), original);
  await start();
  assert.deepEqual(await (await request('/api/visits')).json(), latest);
  assert.deepEqual(await (await replayDelete()).json(), { acknowledgedIds: [deleteId] });
  assert.deepEqual(await (await sync([late])).json(), { acknowledgedIds: [late.id] });
  assert.deepEqual(await (await request('/api/visits')).json(), latest);
  assert.deepEqual(await (await request('/api/visits', { token: tokens[1] })).json(), otherVisits);
  assert.equal((await upload(photo)).status, 409);
  assert.deepEqual((await listPhotos(tokens[0])).photos, []);
  const recoveredPhotos = await listPhotos(tokens[1]);
  assert.deepEqual(recoveredPhotos, otherPhotos);
  const [recovered] = recoveredPhotos.photos;
  for (const [route, expected] of [
    [recovered.originalPath, otherPng],
    [recovered.thumbnailPath, otherThumbnail],
  ]) {
    assert.equal((await request(route)).status, 404);
    const response = await request(route, { token: tokens[1] });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
  }
});

it('rejects inconsistent current history or photo bindings before publishing a recovered database', async () => {
  const photo = metadata();
  assert.equal((await upload(photo)).status, 200);
  await stop();
  const earlier = path.join(directory, 'verified');
  await snapshot.backup(config, earlier);
  await start();
  assert.equal((await removeVisit(parent.entityId)).status, 200);
  await stop();
  const baseline = await files(earlier);
  const current = await fs.readFile(config.dbPath);
  const reject = async (dbPath, error) => {
    const dest = path.join(directory, randomUUID());
    await assert.rejects(snapshot.restoreFiles(earlier, dbPath, dest), error);
    await assert.rejects(fs.stat(snapshot.storage(dest).dbPath), { code: 'ENOENT' });
  };
  await reject(snapshot.storage(earlier).dbPath, /separately/);
  await reject(path.join(directory, 'absent'), { code: 'ENOENT' });
  for (const [statement, error, ...args] of [
    ['UPDATE visits SET deleted_at=NULL WHERE deleted_at IS NOT NULL', /history/],
    ['UPDATE visits SET revision=revision+10 WHERE deleted_at IS NULL', /history/],
    ["UPDATE users SET email=email || '.unrelated'", /history/],
    ['DELETE FROM visit_sync_operations', /history/],
    ['DELETE FROM photo_sync_operations', /history/],
    ['UPDATE visit_photos SET visit_id=?', /Photo records/, otherParent.entityId],
  ]) {
    const copy = path.join(directory, randomUUID());
    await fs.writeFile(copy, current);
    const db = new DatabaseSync(copy);
    try {
      db.prepare(statement).run(...args);
    } finally {
      db.close();
    }
    await reject(copy, error);
  }
  assert.deepEqual(await files(earlier), baseline);
  assert.deepEqual(await fs.readFile(config.dbPath), current);
  await start();
  assert.equal((await upload(metadata({ visitId: otherParent.entityId }))).status, 200);
  await stop();
  await reject(config.dbPath, /Photo records/);
  assert.deepEqual(await files(earlier), baseline);
});

it('restores a stopped server to fresh storage with photos, owners, receipts and deletions intact', async () => {
  const value = metadata();
  const saved = await (await upload(value)).json();
  const shared = metadata({ visitId: otherParent.entityId });
  const hidden = await (await upload(shared)).json();
  assert.equal((await upload(metadata({ visitId: otherParent.entityId }))).status, 200);
  assert.equal((await sync([otherParent], tokens[1])).status, 200);
  assert.equal((await upload(shared, { token: tokens[1], bytes: otherPng })).status, 200);
  const firstPair = await storedPair(shared);
  const retained = await storedPair(shared, users[1]);
  const otherThumbnail = await fs.readFile(retained.thumbnail);
  assert.deepEqual(await fs.readFile(retained.original), otherPng);
  assert.notDeepEqual(otherThumbnail, await fs.readFile(firstPair.thumbnail));
  assert.equal((await removeVisit(otherParent.entityId)).status, 200);
  const legacy = new FormData();
  legacy.set('region_id', 'gb:legacy');
  legacy.set('file', new Blob([jpeg], { type: 'image/jpeg' }), 'legacy.jpg');
  const legacyResponse = await request('/api/photos', { method: 'POST', body: legacy });
  assert.equal(legacyResponse.status, 200);
  const before = await files();
  const visits = await (await request('/api/visits')).json();
  const photos = await (await request('/api/visit-photos')).json();
  const countsBefore = await counts();
  await stop();
  const original = { ...config };
  const backupDir = path.join(directory, 'backup');
  const target = path.join(directory, 'restored');
  const unregistered = path.join(config.uploadsDir, 'unregistered.jpg');
  await fs.writeFile(unregistered, jpeg);
  const manifest = await snapshot.backup(config, backupDir);
  assert.equal(manifest.photos, 5);
  assert.deepEqual(await snapshot.verify(backupDir), manifest);
  const snapshotBefore = await files(backupDir);
  assert.deepEqual(await snapshot.retention(backupDir), {
    deletedVisits: 1,
    retainedPhotos: 2,
    originalFiles: 2,
    thumbnailFiles: 2,
  });
  assert.deepEqual(await files(backupDir), snapshotBefore);
  assert.deepEqual(await snapshot.restore(backupDir, target), manifest);
  assert.deepEqual(await fs.readFile(unregistered), jpeg);
  assert.deepEqual(await files(snapshot.storage(target).uploadsDir), before);
  config = { ...config, ...snapshot.storage(target) };
  await start();
  assert.deepEqual(await (await request('/api/visits')).json(), visits);
  assert.deepEqual(await (await request('/api/visit-photos')).json(), photos);
  assert.deepEqual(Buffer.from(await (await request(saved.photo.originalPath)).arrayBuffer()), png);
  for (const route of [saved.photo.originalPath, saved.photo.thumbnailPath]) {
    assert.equal((await request(route, { token: tokens[1] })).status, 404);
    assert.equal((await request(route)).status, 200);
  }
  for (const [route, bytes] of [
    [hidden.photo.originalPath, otherPng],
    [hidden.photo.thumbnailPath, otherThumbnail],
  ]) {
    assert.equal((await request(route)).status, 404);
    const response = await request(route, { token: tokens[1] });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.deepEqual(await (await upload(value)).json(), saved);
  assert.deepEqual(await counts(), countsBefore);

  // Count two owners of the same visit ID in a separate snapshot.
  assert.equal((await removeVisit(otherParent.entityId, tokens[1])).status, 200);
  await stop();
  const bothDeleted = path.join(directory, 'both-deleted');
  assert.equal((await snapshot.backup(config, bothDeleted)).photos, 5);
  const bothBefore = await files(bothDeleted);
  assert.deepEqual(await snapshot.retention(bothDeleted), {
    deletedVisits: 2,
    retainedPhotos: 3,
    originalFiles: 3,
    thumbnailFiles: 3,
  });
  assert.deepEqual(await files(bothDeleted), bothBefore);
  assert.deepEqual(await files(backupDir), snapshotBefore);

  await start();
  assert.equal((await removeVisit(parent.entityId)).status, 200);
  await stop();
  assert.deepEqual(await snapshot.verify(backupDir), manifest);
  config = original;
  await start();
  assert.deepEqual(await (await request('/api/visits')).json(), visits);
});

it('refuses an occupied destination, nested copy, unfinished SQLite write or damaged backup', async () => {
  const saved = await (await upload(metadata())).json();
  const row = await backend.db.get(
    'SELECT filename,thumbnail_filename FROM visit_photos WHERE id=?',
    [saved.photo.id],
  );
  await stop();
  const backupDir = path.join(directory, 'backup');
  const target = path.join(directory, 'restored');
  const sidecar = config.dbPath + '-wal';
  await fs.writeFile(sidecar, 'synthetic pending data');
  await assert.rejects(snapshot.backup(config, backupDir), /sidecar/);
  await fs.unlink(sidecar);
  await assert.rejects(
    snapshot.backup(config, path.join(config.uploadsDir, 'nested')),
    /inside source/,
  );
  const manifest = await snapshot.backup(config, backupDir);
  await assert.rejects(snapshot.backup(config, backupDir), { code: 'EEXIST' });
  await assert.rejects(snapshot.restore(backupDir, directory), { code: 'EEXIST' });
  await assert.rejects(
    snapshot.restore(backupDir, path.join(backupDir, 'nested')),
    /inside source/,
  );
  assert.deepEqual(await snapshot.verify(backupDir), manifest);
  const copy = snapshot.storage(backupDir);
  const thumbnail = path.join(copy.uploadsDir, 'thumbnails', row.thumbnail_filename);
  await fs.writeFile(thumbnail, 'synthetic corruption');
  await assert.rejects(snapshot.retention(backupDir), /verification failed/);
  await assert.rejects(snapshot.restore(backupDir, target), /verification failed/);
  await fs.writeFile(path.join(copy.uploadsDir, row.filename), otherPng);
  await assert.rejects(snapshot.retention(backupDir), /differs from/);
  await assert.rejects(snapshot.restore(backupDir, target), /differs from/);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(path.join(config.uploadsDir, row.filename)), png);
});

it('does not mark a missing or linked attachment as a complete backup', async () => {
  await upload(metadata());
  const { filename } = await backend.db.get('SELECT filename FROM visit_photos');
  await stop();
  const file = path.join(config.uploadsDir, filename);
  await fs.rename(file, file + '.original');
  const incomplete = path.join(directory, 'incomplete');
  await assert.rejects(snapshot.backup(config, incomplete), { code: 'ENOENT' });
  await assert.rejects(fs.stat(snapshot.storage(incomplete).dbPath), { code: 'ENOENT' });
  await assert.rejects(snapshot.verify(incomplete), { code: 'ENOENT' });
  await fs.symlink(file + '.original', file);
  const linked = path.join(directory, 'linked');
  await assert.rejects(snapshot.backup(config, linked), /regular file/);
  await assert.rejects(snapshot.verify(linked), { code: 'ENOENT' });
});

it('runs backup, verify, retention and restore with explicit paths and no default data', async () => {
  await stop();
  const tool = path.join(__dirname, '../scripts/storage-snapshot.js');
  const run = (...args) => execFile(process.execPath, [tool, ...args], { cwd: directory });
  const copy = path.join(directory, 'copy with space');
  const target = path.join(directory, 'new server');
  await assert.rejects(run('backup'), /Usage/);
  await assert.rejects(run('retention'), /Usage/);
  await assert.rejects(run('restore-files', copy, target), /Usage/);
  await run('backup', config.dbPath, config.uploadsDir, copy);
  assert.match((await run('verify', copy)).stdout, /Registered photos: 0/);
  assert.deepEqual(JSON.parse((await run('retention', copy)).stdout), {
    deletedVisits: 0,
    retainedPhotos: 0,
    originalFiles: 0,
    thumbnailFiles: 0,
  });
  await run('restore', copy, target);
  await assert.rejects(run('retention', target), (error) => {
    assert.equal(error.stdout, '');
    assert.doesNotMatch(error.stderr, /new server/);
    return true;
  });
  assert.deepEqual(
    await fs.readFile(snapshot.storage(target).dbPath),
    await fs.readFile(config.dbPath),
  );
  await fs.writeFile(snapshot.storage(copy).dbPath, 'broken');
  await assert.rejects(run('verify', copy));
  await fs.writeFile(path.join(copy, 'trip-painting.snapshot.json'), 'private-synthetic-content');
  await assert.rejects(run('retention', copy), (error) => {
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /manifest is not valid JSON/);
    assert.doesNotMatch(error.stderr, /private-synthetic-content|copy with space/);
    return true;
  });
  await assert.rejects(run('verify', copy), (error) => {
    assert.match(error.stderr, /manifest is not valid JSON/);
    assert.doesNotMatch(error.stderr, /private-synthetic-content|copy with space/);
    return true;
  });
});

it('keeps the loopback HTTP server available without TLS and reports a port conflict', async () => {
  await stop();
  const options = { ...config, host: '127.0.0.1', port: 0 };
  backend = await startServer(options);
  server = backend.server;
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  await assert.rejects(startServer({ ...options, port, dbPath: ':memory:' }), {
    code: 'EADDRINUSE',
  });
  assert.equal((await request('/health', { token: null })).status, 200);
  assert.equal((await request('/api/visits')).status, 200);
});

it('serves restored photos over HTTPS with certificate validation and owner checks', async () => {
  const { photo } = await (await upload(metadata())).json();
  await stop();
  const copy = path.join(directory, 'backup');
  const target = path.join(directory, 'restored');
  await snapshot.backup(config, copy);
  await snapshot.restore(copy, target);
  const { dbPath, uploadsDir } = snapshot.storage(target);
  const cert = path.join(directory, 'test.pem');
  const key = path.join(directory, 'test.key');
  const cnf = path.join(directory, 'openssl.cnf');
  await fs.writeFile(
    cnf,
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n',
  );
  await execFile(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      cnf,
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { timeout: 15000 },
  );
  const options = readConfig({
    PORT: '0',
    DB_PATH: dbPath,
    UPLOADS_DIR: uploadsDir,
    JWT_SECRET: config.jwtSecret,
    TLS_CERT_PATH: cert,
    TLS_KEY_PATH: key,
  });
  backend = await startServer({ ...options, logging: false });
  server = backend.server;
  const ca = await fs.readFile(cert);
  const read = (route, token, trust) =>
    new Promise((resolve, reject) => {
      const req = https.get(
        {
          host: '127.0.0.1',
          port: server.address().port,
          path: route,
          agent: false,
          ca: trust,
          rejectUnauthorized: true,
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        },
        (response) => {
          const chunks = [];
          const authorized = response.socket.authorized;
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () =>
            resolve({ authorized, status: response.statusCode, bytes: Buffer.concat(chunks) }),
          );
        },
      );
      req.setTimeout(5000, () => req.destroy(new Error('HTTPS timeout')));
      req.on('error', reject);
    });
  await assert.rejects(read('/health'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  const original = await read(photo.originalPath, tokens[0], ca);
  assert.equal(original.authorized, true);
  assert.equal(original.status, 200);
  assert.deepEqual(original.bytes, png);
  assert.equal((await read(photo.thumbnailPath, tokens[0], ca)).status, 200);
  assert.equal((await read(photo.originalPath, tokens[1], ca)).status, 404);
  assert.equal((await read(photo.originalPath, null, ca)).status, 401);
});

it('rejects partial or invalid HTTPS configuration before touching storage', async () => {
  const dbPath = path.join(directory, 'untouched.sqlite');
  const file = path.join(directory, 'invalid.pem');
  await fs.writeFile(file, 'not a certificate');
  const env = {
    PORT: '0',
    DB_PATH: dbPath,
    UPLOADS_DIR: config.uploadsDir,
    JWT_SECRET: config.jwtSecret,
  };
  assert.equal(readConfig(env).tls, null);
  for (const field of ['TLS_KEY_PATH', 'TLS_CERT_PATH'])
    assert.throws(() => readConfig({ ...env, [field]: file }), /TLS_CERT_PATH/);
  await assert.rejects(
    startServer(readConfig({ ...env, TLS_KEY_PATH: file, TLS_CERT_PATH: file })),
  );
  await assert.rejects(fs.stat(dbPath), { code: 'ENOENT' });
});

it('records a fresh operation for identical photo content without creating new files or revisions', async () => {
  const value = metadata();
  const first = await (await upload(value)).json();
  const before = await files();
  const next = { ...value, operationId: randomUUID() };
  const response = await upload(next);
  assert.equal(response.status, 200);
  const replay = await response.json();
  assert.equal(replay.acknowledgedId, next.operationId);
  assert.deepEqual(replay.photo, first.photo);
  assert.deepEqual(await files(), before);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 2,
  });
});

it('rejects reused operation IDs with different photo, bytes, visit or timestamp without changing stored content', async () => {
  const value = metadata();
  assert.equal((await upload(value)).status, 200);
  const before = await files();
  for (const [changed, options] of [
    [{ ...value, id: randomUUID() }, {}],
    [value, { bytes: otherPng }],
    [{ ...value, visitId: otherParent.entityId }, {}],
    [{ ...value, createdAt: String(Number(value.createdAt) + 0.25) }, {}],
  ])
    assert.equal((await upload(changed, options)).status, 409);
  assert.deepEqual(await files(), before);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

it('rejects changed existing photo content even when the operation ID is new', async () => {
  const value = metadata();
  const saved = await (await upload(value)).json();
  const before = await files();
  for (const [changed, options] of [
    [{ ...value, operationId: randomUUID() }, { bytes: otherPng }],
    [{ ...value, operationId: randomUUID(), visitId: otherParent.entityId }, {}],
    [
      {
        ...value,
        operationId: randomUUID(),
        createdAt: String(Number(value.createdAt) + 0.5),
      },
      {},
    ],
  ])
    assert.equal((await upload(changed, options)).status, 409);
  assert.deepEqual((await (await request('/api/visit-photos')).json()).photos, [saved.photo]);
  assert.deepEqual(await files(), before);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

it('isolates identical photo, operation and visit UUIDs by account', async () => {
  assert.equal((await sync([parent], tokens[1])).status, 200);
  const value = metadata();
  const a = await (await upload(value)).json();
  assert.deepEqual(
    (await (await request('/api/visit-photos', { token: tokens[1] })).json()).photos,
    [],
  );
  assert.equal((await request(a.photo.originalPath, { token: tokens[1] })).status, 404);
  const response = await upload(value, { token: tokens[1], bytes: otherPng });
  assert.equal(response.status, 200);
  const b = await response.json();
  assert.equal(b.photo.id, a.photo.id);
  assert.notEqual(b.photo.sha256, a.photo.sha256);
  assert.deepEqual(Buffer.from(await (await request(a.photo.originalPath)).arrayBuffer()), png);
  assert.deepEqual(
    Buffer.from(await (await request(b.photo.originalPath, { token: tokens[1] })).arrayBuffer()),
    otherPng,
  );
  assert.deepEqual(await counts(), {
    visit_photos: 2,
    visit_photo_changes: 2,
    photo_sync_operations: 2,
  });
  assert.equal(Object.keys(await files()).length, 4);
});

it('normalizes equivalent UUID casing without duplicating a photo or receipt', async () => {
  const value = metadata();
  const upper = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === 'createdAt' ? entry : entry.toUpperCase(),
    ]),
  );
  const response = await upload(upper);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).photo.id, value.id);
  assert.equal((await upload(value)).status, 200);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

it('requires an existing active GPS parent owned by the authenticated account', async () => {
  for (const [value, options] of [
    [metadata({ visitId: randomUUID() }), {}],
    [metadata(), { token: tokens[1] }],
  ])
    assert.equal((await upload(value, options)).status, 404);
  assert.equal((await removeVisit(parent.entityId)).status, 200);
  assert.equal((await upload(metadata())).status, 409);
  assert.deepEqual(await files(), {});
  assert.deepEqual(await counts(), {
    visit_photos: 0,
    visit_photo_changes: 0,
    photo_sync_operations: 0,
  });
});

it('hides both file variants and metadata after parent deletion and rejects old or fresh upload operations', async () => {
  const value = metadata();
  const saved = await (await upload(value)).json();
  const before = await files();
  assert.equal((await removeVisit(parent.entityId)).status, 200);
  assert.equal((await upload(value)).status, 409);
  assert.equal((await upload({ ...value, operationId: randomUUID() })).status, 409);
  for (const route of [saved.photo.originalPath, saved.photo.thumbnailPath])
    assert.equal((await request(route)).status, 404);
  assert.deepEqual((await (await request('/api/visit-photos')).json()).photos, []);
  assert.deepEqual(await files(), before);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

it('paginates only this account active-parent photos across revision gaps and validates cursors', async () => {
  const first = metadata();
  await upload(first);
  await sync([parent], tokens[1]);
  await upload(metadata(), { token: tokens[1] });
  await upload(metadata({ visitId: otherParent.entityId }));
  const last = metadata();
  await upload(last);
  await removeVisit(otherParent.entityId);
  let response = await request('/api/visit-photos?limit=1');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  let page = await response.json();
  assert.deepEqual(
    page.photos.map((photo) => photo.id),
    [first.id],
  );
  assert.equal(page.hasMore, true);
  const cursor = page.cursor;
  page = await (await request(`/api/visit-photos?after=${cursor}&limit=1`)).json();
  assert.deepEqual(
    page.photos.map((photo) => photo.id),
    [last.id],
  );
  assert.equal(page.cursor > cursor, true);
  assert.equal(page.hasMore, false);
  const empty = await (await request(`/api/visit-photos?after=${page.cursor}`)).json();
  assert.deepEqual(empty, { photos: [], cursor: page.cursor, hasMore: false });
  for (const query of [
    'after=-1',
    'after=1.2',
    'after=9007199254740992',
    'after=1&after=2',
    'limit=0',
    'limit=501',
    'limit=x',
    'user_id=2',
  ])
    assert.equal((await request('/api/visit-photos?' + query)).status, 400);
});

it('rejects missing, duplicate, unrecognized and malformed metadata before keeping any files', async () => {
  const value = metadata();
  for (const key of ['id', 'visitId', 'operationId']) {
    for (const invalid of [undefined, '', 'not-a-uuid', '../../private'])
      assert.equal((await upload({ ...value, [key]: invalid })).status, 400);
  }
  for (const invalid of [undefined, '', ' ', 'NaN', 'Infinity', '-1', '9007199254740992'])
    assert.equal((await upload({ ...value, createdAt: invalid })).status, 400);
  assert.equal((await upload(value, { extra: [['id', value.id]] })).status, 400);
  assert.equal((await upload(value, { extra: [['userId', String(users[1])]] })).status, 400);
  assert.equal((await upload(value, { field: 'wrong-file-field' })).status, 400);
  assert.equal((await upload(value, { omitFile: true })).status, 400);
  assert.deepEqual(await files(), {});
  assert.deepEqual(await counts(), {
    visit_photos: 0,
    visit_photo_changes: 0,
    photo_sync_operations: 0,
  });
});

it('rejects invalid images, unsupported media and actual-format MIME mismatches without storing bytes', async () => {
  const gif = await sharp(png).gif().toBuffer();
  for (const options of [
    { type: 'text/plain' },
    { bytes: Buffer.from('not an image') },
    { bytes: png, type: 'image/jpeg' },
    { bytes: jpeg, type: 'image/png' },
    { bytes: gif, type: 'image/gif' },
    { bytes: png.subarray(0, 30) },
  ])
    assert.equal((await upload(metadata(), options)).status, 400);
  assert.deepEqual(await files(), {});
  assert.deepEqual(await counts(), {
    visit_photos: 0,
    visit_photo_changes: 0,
    photo_sync_operations: 0,
  });
});

it('accepts exactly 10MiB and rejects bytes beyond that limit without altering the accepted photo', async () => {
  const boundary = Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024 - png.length)]);
  const value = metadata();
  const accepted = await upload(value, { bytes: boundary });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).photo.byteLength, boundary.length);
  const before = await files();
  assert.equal(
    (
      await upload(metadata(), {
        bytes: Buffer.concat([boundary, Buffer.from([0])]),
      })
    ).status,
    413,
  );
  assert.deepEqual(await files(), before);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

it('accepts the 25-million-pixel boundary and rejects larger decoded dimensions', async () => {
  const boundary = await sharp({
    create: { width: 5000, height: 5000, channels: 3, background: '#113355' },
  })
    .png()
    .toBuffer();
  assert.equal((await upload(metadata(), { bytes: boundary })).status, 200);
  const before = await files();
  const excessive = await sharp({
    create: { width: 5001, height: 5000, channels: 3, background: '#113355' },
  })
    .png()
    .toBuffer();
  assert.equal([400, 413].includes((await upload(metadata(), { bytes: excessive })).status), true);
  assert.deepEqual(await files(), before);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

it('rolls back photo metadata and receipts and removes only new files on receipt persistence failure', async () => {
  const value = metadata();
  assert.equal((await upload(value)).status, 200);
  await fs.writeFile(
    path.join(config.uploadsDir, 'unregistered-legacy.jpg'),
    'preserved legacy attachment',
  );
  const before = await files();
  const saved = await backend.db.all('SELECT * FROM visit_photos');
  await backend.db.exec(
    "CREATE TRIGGER fail_photo_receipt BEFORE INSERT ON photo_sync_operations BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END;",
  );
  for (const next of [metadata(), { ...value, operationId: randomUUID() }]) {
    const response = await upload(next);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).message, 'An unexpected error occurred.');
    assert.deepEqual(await files(), before);
    assert.deepEqual(await backend.db.all('SELECT * FROM visit_photos'), saved);
    assert.deepEqual(await counts(), {
      visit_photos: 1,
      visit_photo_changes: 1,
      photo_sync_operations: 1,
    });
  }
  await backend.db.exec('DROP TRIGGER fail_photo_receipt');
  assert.equal((await upload(metadata())).status, 200);
});

it('cleans partial new file writes while preserving existing photo bytes and metadata', async () => {
  assert.equal((await upload(metadata())).status, 200);
  const before = await files();
  const saved = await backend.db.all('SELECT * FROM visit_photos');
  const originalWrite = fs.writeFile;
  let writes = 0;
  fs.writeFile = async (...args) => {
    if (++writes === 2) {
      await originalWrite(args[0], Buffer.from('partial synthetic thumbnail'));
      throw new Error('synthetic partial file write failure');
    }
    return originalWrite(...args);
  };
  let response;
  try {
    response = await upload(metadata());
  } finally {
    fs.writeFile = originalWrite;
  }
  assert.equal(response.status, 500);
  assert.equal((await response.json()).message, 'An unexpected error occurred.');
  assert.equal(writes, 2);
  assert.deepEqual(await files(), before);
  assert.deepEqual(await backend.db.all('SELECT * FROM visit_photos'), saved);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
});

for (const unreadable of [false, true])
  it(`preserves committed files after an uncertain commit result${unreadable ? ' even when cleanup ownership lookup also fails' : ''}`, async () => {
    assert.equal((await upload(metadata())).status, 200);
    const previous = await files();
    const value = metadata();
    const transaction = backend.db.transaction;
    const get = backend.db.get;
    let committed = false;
    backend.db.transaction = async (operation) => {
      const result = await transaction(operation);
      committed = true;
      throw new Error('synthetic failure after database commit');
    };
    if (unreadable)
      backend.db.get = (...args) => {
        if (committed) throw new Error('synthetic cleanup lookup failure');
        return get(...args);
      };
    let response;
    try {
      response = await upload(value);
    } finally {
      backend.db.transaction = transaction;
      backend.db.get = get;
    }
    assert.equal(response.status, 500);
    assert.equal((await response.json()).message, 'An unexpected error occurred.');
    assert.deepEqual(await counts(), {
      visit_photos: 2,
      visit_photo_changes: 2,
      photo_sync_operations: 2,
    });
    const after = await files();
    assert.equal(Object.keys(after).length, 4);
    for (const [filename, hash] of Object.entries(previous)) assert.equal(after[filename], hash);
    const replay = await upload(value);
    assert.equal(replay.status, 200);
    const result = await replay.json();
    assert.equal(result.acknowledgedId, value.operationId);
    assert.deepEqual(
      Buffer.from(await (await request(result.photo.originalPath)).arrayBuffer()),
      png,
    );
    assert.equal(
      (
        await sharp(
          Buffer.from(await (await request(result.photo.thumbnailPath)).arrayBuffer()),
        ).metadata()
      ).format,
      'jpeg',
    );
    assert.deepEqual(await files(), after);
    assert.deepEqual(await counts(), {
      visit_photos: 2,
      visit_photo_changes: 2,
      photo_sync_operations: 2,
    });
  });

it('preserves a pre-existing file when exclusive creation encounters a name collision', async () => {
  const originalOpen = fs.open;
  const originalWrite = fs.writeFile;
  let collision;
  fs.open = async (filename, flags, mode) => {
    if (
      !collision &&
      flags === 'wx' &&
      path.resolve(filename).startsWith(config.uploadsDir + path.sep)
    ) {
      collision = filename;
      await originalWrite(filename, 'another request owns this file');
    }
    return originalOpen(filename, flags, mode);
  };
  let response;
  try {
    response = await upload(metadata());
  } finally {
    fs.open = originalOpen;
  }
  assert.equal(response.status, 500);
  assert.equal(await fs.readFile(collision, 'utf8'), 'another request owns this file');
  assert.deepEqual(await counts(), {
    visit_photos: 0,
    visit_photo_changes: 0,
    photo_sync_operations: 0,
  });
  assert.equal(Object.keys(await files()).length, 1);
});

it('serializes a parent deletion racing an upload and never exposes the attachment after deletion commits', async () => {
  const value = metadata();
  const entered = gate(),
    release = gate(),
    deletionQueued = gate();
  const originalWrite = fs.writeFile;
  const originalGet = backend.db.get;
  let held = false,
    uploading,
    deleting;
  fs.writeFile = async (...args) => {
    if (!held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return originalWrite(...args);
  };
  try {
    uploading = upload(value);
    await bounded(entered.promise);
    backend.db.get = (...args) => {
      deletionQueued.resolve();
      return originalGet(...args);
    };
    deleting = removeVisit(parent.entityId);
    await bounded(deletionQueued.promise);
    release.resolve();
    assert.equal((await uploading).status, 200);
    assert.equal((await deleting).status, 200);
  } finally {
    release.resolve();
    fs.writeFile = originalWrite;
    backend.db.get = originalGet;
    if (uploading) await uploading.catch(() => undefined);
    if (deleting) await deleting.catch(() => undefined);
  }
  assert.equal((await request(`/api/visit-photos/${value.id}/original`)).status, 404);
  assert.equal((await request(`/api/visit-photos/${value.id}/thumbnail`)).status, 404);
  assert.deepEqual((await (await request('/api/visit-photos')).json()).photos, []);
  assert.equal((await upload(value)).status, 409);
  assert.deepEqual(await counts(), {
    visit_photos: 1,
    visit_photo_changes: 1,
    photo_sync_operations: 1,
  });
  assert.equal(Object.keys(await files()).length, 2);
  assert.deepEqual(await backend.db.all('PRAGMA foreign_key_check'), []);
});
