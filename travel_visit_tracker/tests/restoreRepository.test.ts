import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Repository } from '../src/storage/repository';
import { remotePhoto, remoteVisit, visitPage, photoPage } from '../src/storage/restore';
import {
  adapter,
  epoch,
  fixture,
  owner,
  pack,
  regions,
  visit,
  photo,
  page,
} from './restoreFixture';
let f: Awaited<ReturnType<typeof fixture>>;
const current = () => true;
beforeEach(async () => {
  f = await fixture();
});
afterEach(() => f.close());
async function queue(v = visit(), p = photo(v)) {
  await f.repo.restoration.saveVisits(0, page([v]), current);
  await f.repo.restoration.applyVisits(current);
  await f.repo.restoration.savePhotos(0, page([p]), current);
  return { v, p };
}
const uri = () => `visit-photos/restored-${randomUUID()}.png`;
describe('restoration data preservation and queues', () => {
  it.each(['pending', 'blocked'])(
    'reconciles interrupted v5 visit deletions only for validated rows of the same owner (%s)',
    async (state) => {
      const { v, p } = await queue();
      // Older clients could also save a deletion as blocked before retiring the download.
      const problem = state === 'blocked' ? 'localChanges' : null;
      const deleted = { ...v, revision: 102, deletedAt: epoch + 600000 };
      f.db
        .prepare(
          'UPDATE restore_visits SET payload=?,revision=102,state=?,problem=? WHERE owner_id=?',
        )
        .run(JSON.stringify(deleted), state, problem, owner);
      f.db.prepare('UPDATE restore_state SET visit_cursor=102 WHERE owner_id=?').run(owner);
      const copy = f.db.prepare(
        'INSERT INTO restore_photos SELECT ?,id,revision,payload,state,problem FROM restore_photos WHERE owner_id=?',
      );
      for (const other of [
        'other',
        'bad-payload',
        'bad-id',
        'bad-revision',
        'bad-time',
        'conflict',
      ]) {
        copy.run(other, owner);
        const payload = { ...deleted };
        if (other === 'bad-id') payload.id = randomUUID();
        if (other === 'bad-time') payload.deletedAt = -1;
        f.db
          .prepare('INSERT INTO restore_visits VALUES (?,?,?,?,?,?)')
          .run(
            other,
            v.id,
            other === 'bad-revision' ? 101 : 102,
            other === 'bad-payload'
              ? '{'
              : JSON.stringify(other === 'other' ? { ...v, revision: 102 } : payload),
            other === 'conflict' ? 'blocked' : state,
            other === 'conflict' ? 'conflict' : problem,
          );
      }
      const rows = () =>
        f.db.prepare('SELECT * FROM restore_photos WHERE owner_id!=? ORDER BY owner_id').all(owner);
      const others = rows();
      const reopened = new Repository(f.connection);
      for (let i = 0; i < 2; i++) {
        await reopened.initialize(pack, regions);
        expect(await f.repo.restoration.state()).toMatchObject({
          visitCursor: 102,
          pendingVisits: 1,
          pendingPhotos: 0,
          photoCursor: 1,
        });
        expect(
          f.db
            .prepare('SELECT state FROM restore_photos WHERE owner_id=? AND id=?')
            .get(owner, p.id),
        ).toEqual({ state: 'deleted' });
        expect(rows()).toEqual(others);
        expect(
          f.db.prepare('SELECT state,problem FROM restore_visits WHERE owner_id=?').get(owner),
        ).toEqual({ state, problem });
      }
    },
  );
  it('drops only a confirmed local deletion’s pending downloads, retaining its outgoing deletion', async () => {
    const { v, p } = await queue();
    const restore = f.repo.restoration;
    const missing = photo(v, { revision: 2 });
    const path = uri();
    await restore.completePhoto(p, path, current);
    await restore.savePhotos(1, page([missing]), current);
    const before = await restore.state();
    const id = randomUUID();
    await expect(f.repo.deleteVisit(v.id, id, epoch + 500000, [])).rejects.toThrow(/사진/);
    expect(await restore.state()).toEqual(before);
    expect(await f.repo.deleteVisit(v.id, id, epoch + 500000, [p.id])).toEqual([path]);
    expect(await f.repo.pendingVisitOperations()).toMatchObject([{ id, operation: 'delete' }]);
    expect(await restore.state()).toMatchObject({ pendingPhotos: 0, photoCursor: 2 });
    expect(await restore.nextPhotos()).toEqual([]);
    expect(await restore.completePhoto(missing, uri(), current)).toBe(false);
  });
  it('retires downloads in the deletion transaction without touching sibling visits or upload holds', async () => {
    const restore = f.repo.restoration;
    const deleted = visit(),
      sibling = visit({ revision: 2 }),
      held = visit({ revision: 3 });
    await restore.saveVisits(0, page([deleted, sibling, held]), current);
    await restore.applyVisits(current);
    const pending = Array.from({ length: 101 }, (_, i) => photo(deleted, { revision: i + 1 }));
    const healthy = photo(sibling, { revision: 102 }),
      waiting = photo(held, { revision: 103 });
    await restore.savePhotos(0, page(pending.slice(0, 100)), current);
    await restore.savePhotos(100, page([pending[100], healthy, waiting]), current);
    await restore.blockPhoto(pending[0], current);
    await f.repo.addPhoto({
      id: randomUUID(),
      visitId: held.id,
      uri: uri(),
      createdAt: epoch + 450000,
    });
    const upload = await f.repo.pendingPhotoOperations();
    const deletionPage = page(
      [deleted, held].map((v, i) => ({
        ...v,
        revision: i + 4,
        deletedAt: epoch + 500000,
      })),
    );
    const before = await restore.state();
    f.db.exec(`CREATE TRIGGER fail_retire BEFORE UPDATE ON restore_photos
      WHEN NEW.state='deleted' BEGIN SELECT RAISE(ABORT, 'retire failed'); END`);
    await expect(restore.saveVisits(3, deletionPage, current)).rejects.toThrow(/retire failed/);
    expect(await restore.state()).toEqual(before);
    expect((await f.repo.snapshot(false)).visits).toHaveLength(3);
    f.db.exec('DROP TRIGGER fail_retire');
    await restore.saveVisits(3, deletionPage, current);
    expect(await restore.state()).toMatchObject({
      visitCursor: 5,
      pendingPhotos: 1,
      heldPhotoIds: [upload[0].entityId],
    });
    await restore.applyVisits(current);
    expect(await restore.state()).toMatchObject({
      pendingPhotos: 1,
      pendingVisits: 1,
      blocked: 1,
      photoScan: before.photoScan,
      photoCursor: 103,
      heldPhotoIds: [upload[0].entityId],
    });
    expect(await restore.nextPhotos()).toEqual([healthy]);
    expect(await f.repo.pendingPhotoOperations()).toEqual(upload);
    expect(
      f.db
        .prepare(
          "SELECT count(*) AS n FROM restore_photos WHERE state='deleted' AND problem IS NULL",
        )
        .get(),
    ).toEqual({ n: 102 });
  });
  it('leaves another account with the same IDs and unverifiable pending rows alone', async () => {
    const { v, p } = await queue();
    const other = new Repository(f.connection, 'account:synthetic:other');
    await other.activateOwner();
    await other.restoration.saveVisits(0, page([v]), current);
    await other.restoration.applyVisits(current);
    await other.restoration.savePhotos(0, page([p]), current);
    await f.repo.activateOwner();
    const restore = f.repo.restoration;
    const broken = photo(v, { revision: 2 });
    await restore.savePhotos(1, page([broken]), current);
    f.db
      .prepare('UPDATE restore_photos SET payload=? WHERE owner_id=? AND id=?')
      .run('{', owner, broken.id);
    await restore.saveVisits(1, page([{ ...v, revision: 2, deletedAt: epoch + 500000 }]), current);
    await restore.applyVisits(current);
    expect(
      f.db.prepare("SELECT id FROM restore_photos WHERE owner_id=? AND state='pending'").all(owner),
    ).toEqual([{ id: broken.id }]);
    await other.activateOwner();
    expect(await other.restoration.nextPhotos()).toEqual([p]);
  });
  it('keeps unreadable visit changes out of photo transfers without hiding local data', async () => {
    const { v } = await queue();
    const id = randomUUID();
    await f.repo.addPhoto({ id, visitId: v.id, uri: uri(), createdAt: epoch + 410000 });
    const restore = f.repo.restoration;
    await restore.saveVisits(1, page([{ ...v, revision: 2 }]), current);
    await restore.applyVisits(current);
    expect(await restore.state()).toMatchObject({ blocked: 1, heldPhotoIds: [] });
    const before = await f.repo.pendingPhotoOperations();
    for (const payload of ['{', JSON.stringify({ ...v, deletedAt: epoch + 540000 })]) {
      f.db
        .prepare('UPDATE restore_visits SET payload=? WHERE owner_id=? AND id=?')
        .run(payload, owner, v.id);
      expect(await restore.state()).toMatchObject({ heldPhotoIds: [], unverifiedPhotoIds: [id] });
      expect((await f.repo.snapshot(false)).photos[0].id).toBe(id);
      expect(await f.repo.pendingPhotoOperations()).toEqual(before);
    }
  });
  it('identifies only unsent photos of a remotely deleted visit, including after reopening', async () => {
    const { v, p } = await queue();
    await f.repo.restoration.completePhoto(p, uri(), current);
    const other = visit({ revision: 2 });
    const restore = f.repo.restoration;
    await restore.saveVisits(1, page([other]), current);
    await restore.applyVisits(current);
    const attach = async (visitId: string) => {
      const id = randomUUID();
      await f.repo.addPhoto({ id, visitId, uri: uri(), createdAt: epoch + 410000 });
      return id;
    };
    const held: string[] = [await attach(v.id), await attach(v.id)];
    await attach(other.id);
    const before = await f.repo.pendingPhotoOperations();
    expect((await restore.state()).heldPhotoIds).toEqual([]);
    await restore.saveVisits(2, page([{ ...v, revision: 3, deletedAt: epoch + 540000 }]), current);
    expect([...(await restore.state()).heldPhotoIds].sort()).toEqual([...held].sort());
    await restore.applyVisits(current);
    const db = new DatabaseSync(f.path);
    try {
      const reopened = new Repository(adapter(db), owner);
      const state = await reopened.restoration.state();
      expect([...state.heldPhotoIds].sort()).toEqual([...held].sort());
      expect(state.blocked).toBe(1);
      expect(await reopened.pendingPhotoOperations()).toEqual(before);
      expect((await reopened.snapshot(false)).photos).toHaveLength(4);
      const second = new Repository(adapter(db), 'account:synthetic:other');
      await second.activateOwner();
      await second.restoration.saveVisits(0, page([v]), current);
      await second.restoration.applyVisits(current);
      await second.addPhoto({ id: held[0], visitId: v.id, uri: uri(), createdAt: epoch + 440000 });
      expect((await second.restoration.state()).heldPhotoIds).toEqual([]);
      await reopened.activateOwner();
      await reopened.deleteVisit(v.id, randomUUID(), epoch + 600000);
      expect((await reopened.restoration.state()).heldPhotoIds).toEqual([]);
      expect((await reopened.pendingPhotoOperations()).map((o) => o.entityId)).toEqual(
        before.filter((o) => !held.includes(o.entityId)).map((o) => o.entityId),
      );
    } finally {
      db.close();
    }
  });
  it('adds restore tables to a frozen v3 database without changing any existing rows', async () => {
    const old = new DatabaseSync(':memory:');
    old.exec(readFileSync(new URL('./fixtures/schema-v3.sql', import.meta.url), 'utf8'));
    old.prepare('INSERT INTO region_packs VALUES (?,?,?)').run(pack.id, pack.version, pack.count);
    old.prepare('INSERT INTO regions VALUES (?,?,?)').run('A', pack.id, 'Synthetic A');
    const v = visit(),
      p = photo(v);
    for (const who of ['guest', owner, 'account:synthetic:other']) {
      old.prepare('INSERT INTO settings VALUES (?,?)').run(`${who}:synthetic`, 'preserved');
      old
        .prepare('INSERT INTO visits VALUES (?,?,?,?,?,?,?,?)')
        .run(v.id, who, v.sessionId, 'A', v.startedAt, v.confirmedAt, 'gps', null);
      old
        .prepare('INSERT INTO photos VALUES (?,?,?,?,?)')
        .run(p.id, who, v.id, 'visit-photos/existing.png', p.createdAt);
      old
        .prepare('INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?)')
        .run('same-operation', who, 'photo', p.id, 'upsert', 'exact payload', epoch, 3);
    }
    const tables = [
      'settings',
      'visits',
      'photos',
      'outbox',
      'photo_backup_metadata',
      'region_packs',
      'regions',
      'candidates',
    ];
    const before = tables.map((t) => old.prepare(`SELECT * FROM ${t}`).all());
    await new Repository(adapter(old), owner).initialize(pack, regions);
    expect(tables.map((t) => old.prepare(`SELECT * FROM ${t}`).all())).toEqual(before);
    expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 5 });
    expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    old.close();
  });
  it('rolls back v3 migration on failure and leaves original tables and version intact', async () => {
    const old = new DatabaseSync(':memory:');
    old.exec(readFileSync(new URL('./fixtures/schema-v3.sql', import.meta.url), 'utf8'));
    const connection = adapter(old),
      exec = connection.exec;
    connection.exec = async (sql) => {
      await exec(sql);
      if (sql.includes('CREATE TABLE IF NOT EXISTS restore_photos')) throw Error('disk full');
    };
    const before = old.prepare('SELECT * FROM sqlite_master ORDER BY name').all();
    await expect(new Repository(connection, owner).initialize(pack, regions)).rejects.toThrow(
      'disk full',
    );
    expect(old.prepare('SELECT * FROM sqlite_master ORDER BY name').all()).toEqual(before);
    expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
    old.close();
  });
  it('commits a validated page with its cursor and preserves both after reopen', async () => {
    const v = visit();
    await f.repo.restoration.saveVisits(0, page([v]), current);
    const reopened = new DatabaseSync(f.path);
    const r = new Repository(adapter(reopened), owner);
    expect(await r.restoration.state()).toMatchObject({ visitCursor: 1, pendingVisits: 1 });
    await r.restoration.applyVisits(current);
    expect((await r.snapshot(false)).visits.map((x) => x.id)).toEqual([v.id]);
    expect(f.db.prepare('SELECT * FROM outbox').all()).toEqual([]);
    reopened.close();
  });
  it('rolls back the entire page and cursor when account guard changes inside SQL', async () => {
    let active = true;
    const run = f.connection.run;
    vi.spyOn(f.connection, 'run').mockImplementation(async (sql, ...p) => {
      const r = await run(sql, ...p);
      if (sql.includes('INSERT INTO restore_visits')) active = false;
      return r;
    });
    await expect(f.repo.restoration.saveVisits(0, page([visit()]), () => active)).rejects.toThrow();
    expect(await f.repo.restoration.state()).toMatchObject({ visitCursor: 0, pendingVisits: 0 });
  });
  it('rejects stale cursors, malformed pages and a changed immutable server record atomically', async () => {
    const v = visit();
    await f.repo.restoration.saveVisits(0, page([v]), current);
    await expect(f.repo.restoration.saveVisits(0, page([visit()]), current)).rejects.toThrow();
    await expect(
      f.repo.restoration.saveVisits(1, page([{ ...v, regionId: 'B', revision: 2 }]), current),
    ).rejects.toThrow();
    expect(await f.repo.restoration.state()).toMatchObject({ visitCursor: 1, pendingVisits: 1 });
  });
  it('never resurrects a server tombstone', async () => {
    const v = visit({ deletedAt: epoch + 500000 });
    await f.repo.restoration.saveVisits(0, page([v]), current);
    await expect(
      f.repo.restoration.saveVisits(1, page([{ ...v, revision: 2, deletedAt: null }]), current),
    ).rejects.toThrow();
  });
  it('restores same UUIDs independently for two accounts and rejects inactive writes', async () => {
    const { v, p } = await queue();
    const first = uri();
    expect(await f.repo.restoration.completePhoto(p, first, current)).toBe(true);
    const other = new Repository(f.connection, 'account:synthetic:other');
    await other.activateOwner();
    await expect(f.repo.restoration.saveVisits(1, page([]), current)).rejects.toThrow();
    await other.restoration.saveVisits(0, page([v]), current);
    await other.restoration.applyVisits(current);
    await other.restoration.savePhotos(0, page([p]), current);
    expect(await other.restoration.completePhoto(p, uri(), current)).toBe(true);
    expect(f.db.prepare('SELECT * FROM photos').all()).toHaveLength(2);
    expect(await other.restoration.fileReferenced(first)).toBe(true);
  });
  it('keeps unknown region visits pending without inventing a boundary', async () => {
    await f.repo.restoration.saveVisits(0, page([visit({ regionId: 'not-bundled' })]), current);
    await f.repo.restoration.applyVisits(current);
    expect(await f.repo.restoration.state()).toMatchObject({ blocked: 1, pendingVisits: 1 });
    expect((await f.repo.snapshot(false)).visits).toHaveLength(0);
  });
  it('protects unsent visits, child photos, local deletion, and development rows', async () => {
    const variants = ['outbox', 'child', 'deleted', 'development'];
    const records = variants.map((_, i) => visit({ revision: i + 1 }));
    for (const [i, v] of records.entries()) {
      f.db
        .prepare('INSERT INTO visits VALUES (?,?,?,?,?,?,?,?)')
        .run(
          v.id,
          owner,
          v.sessionId,
          'A',
          v.startedAt,
          v.confirmedAt,
          i === 3 ? 'development' : 'gps',
          i === 2 ? epoch + 500000 : null,
        );
      if (i === 0)
        f.db
          .prepare('INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?)')
          .run('pending', owner, 'visit', v.id, 'upsert', 'unchanged', epoch, 2);
      if (i === 1)
        await f.repo.addPhoto({
          id: randomUUID(),
          visitId: v.id,
          uri: 'visit-photos/unsent.png',
          createdAt: epoch,
        });
    }
    const before = f.db.prepare('SELECT * FROM visits').all();
    const outbox = f.db.prepare('SELECT * FROM outbox').all();
    await f.repo.restoration.saveVisits(0, page(records), current);
    await f.repo.restoration.applyVisits(current);
    expect(await f.repo.restoration.state()).toMatchObject({ blocked: 4 });
    expect(f.db.prepare('SELECT * FROM visits').all()).toEqual(before);
    expect(f.db.prepare('SELECT * FROM outbox').all()).toEqual(outbox);
  });
  it('reflects deletion by hiding the visit while retaining attachment paths and queue history', async () => {
    const { v, p } = await queue();
    const file = uri();
    await f.repo.restoration.completePhoto(p, file, current);
    await f.repo.restoration.saveVisits(
      1,
      page([{ ...v, deletedAt: epoch + 500000, revision: 2 }]),
      current,
    );
    await f.repo.restoration.applyVisits(current);
    expect((await f.repo.snapshot(false)).visits).toHaveLength(0);
    expect(f.db.prepare('SELECT uri FROM photos').all()).toEqual([{ uri: file }]);
    expect(await f.repo.photoBackupState()).toEqual({ pendingPhotos: 0, backedUpPhotos: 0 });
  });
  it('waits for the owned parent, and deleted parents never download', async () => {
    const v = visit(),
      p = photo(v);
    await f.repo.restoration.savePhotos(0, page([p]), current);
    expect(await f.repo.restoration.photoDisposition(p, current)).toMatchObject({
      kind: 'blocked',
    });
    await f.repo.restoration.saveVisits(
      0,
      page([
        {
          ...v,
          sessionId: null,
          regionId: null,
          startedAt: null,
          confirmedAt: null,
          source: null,
          deletedAt: epoch,
        },
      ]),
      current,
    );
    // Saving the deletion has already retired p. Any earlier candidate is now stale.
    expect(f.db.prepare('SELECT state FROM restore_photos WHERE id=?').get(p.id)).toEqual({
      state: 'deleted',
    });
    expect(await f.repo.restoration.photoDisposition(p, current)).toMatchObject({ kind: 'stale' });
    const late = photo(v, { revision: 2 });
    await f.repo.restoration.savePhotos(1, page([late]), current);
    expect(await f.repo.restoration.photoDisposition(late, current)).toMatchObject({
      kind: 'deleted',
    });
    expect(await f.repo.restoration.nextPhotos()).toEqual([]);
  });
  it('keeps an existing local photo and never labels unverified bytes as a download', async () => {
    const { v, p } = await queue();
    f.db
      .prepare('INSERT INTO photos VALUES (?,?,?,?,?)')
      .run(p.id, owner, v.id, 'visit-photos/preserve.png', p.createdAt);
    expect(await f.repo.restoration.photoDisposition(p, current)).toMatchObject({
      kind: 'existing',
    });
    expect(await f.repo.restoration.completePhoto(p, uri(), current)).toBe(false);
    expect(f.db.prepare('SELECT uri FROM photos').get()).toEqual({
      uri: 'visit-photos/preserve.png',
    });
    expect(await f.repo.photoBackupState()).toEqual({ pendingPhotos: 0, backedUpPhotos: 0 });
  });
  it('registers the photo and cursor atomically, without upload operations or fake ACKs', async () => {
    const { p } = await queue();
    const file = uri();
    expect(await f.repo.restoration.completePhoto(p, file, current)).toBe(true);
    expect(await f.repo.photoBackupState()).toEqual({ pendingPhotos: 0, backedUpPhotos: 1 });
    expect(f.db.prepare('SELECT * FROM outbox').all()).toEqual([]);
    expect(f.db.prepare('SELECT * FROM photo_backup_metadata').all()).toEqual([]);
    expect(await f.repo.restoration.state()).toMatchObject({
      photoScan: p.revision,
      pendingPhotos: 0,
    });
  });
  it('rolls back photo registration on a changed guard then permits a later retry', async () => {
    const { p } = await queue();
    const run = f.connection.run;
    let active = true;
    const spy = vi.spyOn(f.connection, 'run').mockImplementation(async (sql, ...params) => {
      const r = await run(sql, ...params);
      if (sql.startsWith('INSERT INTO photos')) active = false;
      return r;
    });
    await expect(f.repo.restoration.completePhoto(p, uri(), () => active)).rejects.toThrow();
    spy.mockRestore();
    expect(f.db.prepare('SELECT * FROM photos').all()).toHaveLength(0);
    expect(await f.repo.restoration.state()).toMatchObject({ photoScan: 0, pendingPhotos: 1 });
    expect(await f.repo.restoration.completePhoto(p, uri(), current)).toBe(true);
  });
  it('rechecks parent/local changes at file registration time', async () => {
    const { v, p } = await queue();
    expect(await f.repo.restoration.photoDisposition(p, current)).toMatchObject({
      kind: 'download',
    });
    await f.repo.addPhoto({
      id: randomUUID(),
      visitId: v.id,
      uri: 'visit-photos/new-local.png',
      createdAt: epoch,
    });
    expect(await f.repo.restoration.completePhoto(p, uri(), current)).toBe(false);
    expect(f.db.prepare('SELECT uri FROM photos').all()).toEqual([
      { uri: 'visit-photos/new-local.png' },
    ]);
  });
});
describe('remote response validation', () => {
  it.each(['../../private', 'https://other.test/private', '/api/visit-photos/other/original'])(
    'rejects unsafe download paths %s',
    (path) => {
      expect(() => remotePhoto({ ...photo(visit()), originalPath: path })).toThrow();
    },
  );
  it('rejects invalid active/tombstone records, revisions, oversized files and nonmonotonic pages', () => {
    const v = visit(),
      p = photo(v);
    for (const invalid of [
      { ...v, confirmedAt: epoch + 1 },
      { ...v, id: v.id.toUpperCase() },
      { ...v, revision: 0 },
      { ...v, sessionId: null },
    ])
      expect(() => remoteVisit(invalid)).toThrow();
    for (const invalid of [
      { ...p, byteLength: 10485761 },
      { ...p, mimeType: 'image/heic' },
      { ...p, sha256: 'a' },
      { ...p, revision: Infinity },
    ])
      expect(() => remotePhoto(invalid)).toThrow();
    expect(() => visitPage({ visits: [v], cursor: 2, hasMore: false }, 0)).toThrow();
    expect(() => visitPage({ visits: [v], cursor: 1, hasMore: true }, 0)).toThrow();
    expect(() => photoPage({ photos: [p, p], cursor: 1, hasMore: false }, 0)).toThrow();
  });
});

describe('download receipts, integrity checks and non-overwriting repair', () => {
  const bind = async () => {
    const item = await queue();
    const path = uri();
    await f.repo.restoration.completePhoto(item.p, path, current);
    return { ...item, path, candidate: { photo: item.p, uri: path } };
  };
  it('binds a verified receipt to the exact owned photo URI and requeues detected damage', async () => {
    const { p, path, candidate } = await bind();
    expect(await f.repo.restoration.fileChecks()).toEqual([candidate]);
    expect(await f.repo.restoration.recordFileCheck(candidate, 'damaged', current)).toBe(true);
    expect(await f.repo.restoration.state()).toMatchObject({
      pendingPhotos: 1,
      damagedPhotos: 1,
      photoScan: 0,
    });
    expect(await f.repo.photoBackupState()).toEqual({ pendingPhotos: 0, backedUpPhotos: 1 });
    expect((await f.repo.restoration.nextPhotos()).map((x) => x.id)).toEqual([p.id]);
    expect(await f.repo.restoration.photoDisposition(p, current)).toMatchObject({
      kind: 'download',
      replaceUri: path,
    });
  });
  it('counts only the current damaged photo in the matching pending or blocked queue', async () => {
    const { v, p, candidate } = await bind();
    const next = photo(v, { revision: p.revision + 1 });
    const restore = f.repo.restoration;
    await restore.savePhotos(p.revision, page([next]), current);
    await restore.recordFileCheck(candidate, 'missing', current);
    await restore.blockPhoto(p, current);
    expect(await restore.state()).toMatchObject({
      pendingPhotos: 2,
      damagedPhotos: 1,
      queuedRepairs: 1,
      blocked: 1,
    });
    // The other photo is still queued. The deleted one can no longer be fetched.
    f.db
      .prepare("UPDATE restore_photos SET state='deleted' WHERE owner_id=? AND id=?")
      .run(owner, p.id);
    expect(await restore.state()).toMatchObject({
      pendingPhotos: 1,
      damagedPhotos: 0,
      unavailablePhotos: 1,
      queuedRepairs: 0,
      blocked: 0,
    });
  });
  it('atomically switches only the matching photo to a new path and retains the old receipt', async () => {
    const { p, path, candidate } = await bind();
    await f.repo.restoration.recordFileCheck(candidate, 'missing', current);
    const next = uri();
    expect(await f.repo.restoration.completePhoto(p, next, current)).toBe(true);
    expect(
      f.db.prepare('SELECT uri FROM photos WHERE owner_id=? AND id=?').get(owner, p.id),
    ).toEqual({ uri: next });
    expect(f.db.prepare('SELECT uri,state FROM restore_files ORDER BY rowid').all()).toEqual([
      { uri: path, state: 'preserved' },
      { uri: next, state: 'valid' },
    ]);
    expect(await f.repo.restoration.state()).toMatchObject({ damagedPhotos: 0, pendingPhotos: 0 });
    expect(f.db.prepare('SELECT * FROM outbox').all()).toEqual([]);
    expect(f.db.prepare('SELECT * FROM photo_backup_metadata').all()).toEqual([]);
    expect(await f.repo.restoration.recordFileCheck(candidate, 'damaged', current)).toBe(false);
    expect(await f.repo.restoration.state()).toMatchObject({ damagedPhotos: 0, pendingPhotos: 0 });
  });
  it('refuses to reuse the damaged path or a path referenced by another photo', async () => {
    const { p, path, candidate } = await bind();
    await f.repo.restoration.recordFileCheck(candidate, 'damaged', current);
    await expect(f.repo.restoration.completePhoto(p, path, current)).rejects.toThrow();
    expect(f.db.prepare('SELECT uri FROM photos WHERE id=?').get(p.id)).toEqual({ uri: path });
    expect(await f.repo.restoration.state()).toMatchObject({ pendingPhotos: 1, damagedPhotos: 1 });
  });
  it('never enrolls an arbitrary existing local photo, even with a restored-looking name', async () => {
    const { v, p } = await queue();
    const path = uri();
    f.db.prepare('INSERT INTO photos VALUES (?,?,?,?,?)').run(p.id, owner, v.id, path, p.createdAt);
    expect(await f.repo.restoration.photoDisposition(p, current)).toMatchObject({
      kind: 'existing',
    });
    expect(await f.repo.restoration.fileChecks()).toEqual([]);
    expect(
      await f.repo.restoration.recordFileCheck({ photo: p, uri: path }, 'damaged', current),
    ).toBe(false);
    expect(f.db.prepare('SELECT * FROM restore_files').all()).toEqual([]);
  });
  it('does not repair across owners or after local metadata/path changes', async () => {
    const { v, p, path, candidate } = await bind();
    const other = new Repository(f.connection, 'account:synthetic:other');
    await other.activateOwner();
    await other.restoration.saveVisits(0, page([v]), current);
    await other.restoration.applyVisits(current);
    await other.restoration.savePhotos(0, page([p]), current);
    const otherPath = uri();
    await other.restoration.completePhoto(p, otherPath, current);
    expect(await other.restoration.recordFileCheck(candidate, 'damaged', current)).toBe(false);
    expect(await other.restoration.state()).toMatchObject({ damagedPhotos: 0, pendingPhotos: 0 });
    await f.repo.activateOwner();
    f.db
      .prepare('UPDATE photos SET uri=? WHERE owner_id=? AND id=?')
      .run('visit-photos/edited-local.png', owner, p.id);
    expect(
      await f.repo.restoration.recordFileCheck({ photo: p, uri: path }, 'missing', current),
    ).toBe(false);
    expect(await f.repo.restoration.state()).toMatchObject({ pendingPhotos: 0 });
  });
  it('blocks repair while any local child changes are waiting and preserves their exact outbox', async () => {
    const { v, p, candidate } = await bind();
    await f.repo.restoration.recordFileCheck(candidate, 'damaged', current);
    await f.repo.addPhoto({
      id: randomUUID(),
      visitId: v.id,
      uri: 'visit-photos/new-local.png',
      createdAt: epoch,
    });
    const before = f.db.prepare('SELECT * FROM outbox').all();
    expect(await f.repo.restoration.photoDisposition(p, current)).toMatchObject({
      kind: 'blocked',
      problem: 'localChanges',
    });
    expect(await f.repo.restoration.completePhoto(p, uri(), current)).toBe(false);
    expect(f.db.prepare('SELECT * FROM outbox').all()).toEqual(before);
  });
  it('honors a later parent tombstone without relinking any file', async () => {
    const { v, p, path, candidate } = await bind();
    await f.repo.restoration.recordFileCheck(candidate, 'missing', current);
    await f.repo.restoration.saveVisits(
      1,
      page([{ ...v, revision: 2, deletedAt: epoch + 500000 }]),
      current,
    );
    await f.repo.restoration.applyVisits(current);
    expect(await f.repo.restoration.completePhoto(p, uri(), current)).toBe(false);
    expect(f.db.prepare('SELECT uri FROM photos WHERE id=?').get(p.id)).toEqual({ uri: path });
    expect(await f.repo.restoration.state()).toMatchObject({ damagedPhotos: 0, pendingPhotos: 0 });
  });
  it('rolls back repair path, history and queue together on an account guard change', async () => {
    const { p, path, candidate } = await bind();
    await f.repo.restoration.recordFileCheck(candidate, 'damaged', current);
    const before = f.db.prepare('SELECT * FROM restore_files').all();
    let active = true;
    const run = f.connection.run;
    const spy = vi.spyOn(f.connection, 'run').mockImplementation(async (sql, ...args) => {
      const result = await run(sql, ...args);
      if (sql.startsWith('UPDATE photos SET uri=')) active = false;
      return result;
    });
    await expect(f.repo.restoration.completePhoto(p, uri(), () => active)).rejects.toThrow();
    spy.mockRestore();
    expect(f.db.prepare('SELECT uri FROM photos WHERE id=?').get(p.id)).toEqual({ uri: path });
    expect(f.db.prepare('SELECT * FROM restore_files').all()).toEqual(before);
    expect(await f.repo.restoration.state()).toMatchObject({ pendingPhotos: 1, damagedPhotos: 1 });
  });
  it('rejects unknown shared receipt paths before handing them to a file reader', async () => {
    const { v, path } = await bind();
    f.db
      .prepare('INSERT INTO photos VALUES (?,?,?,?,?)')
      .run(randomUUID(), owner, v.id, path, epoch);
    await expect(f.repo.restoration.fileChecks()).rejects.toThrow('출처');
  });
});

describe('frozen v4 preservation migration', () => {
  const legacy = readFileSync(new URL('./fixtures/schema-v4.sql', import.meta.url), 'utf8');
  function oldDatabase() {
    const old = new DatabaseSync(':memory:');
    old.exec(legacy);
    old.prepare('INSERT INTO region_packs VALUES (?,?,?)').run(pack.id, pack.version, pack.count);
    old.prepare('INSERT INTO regions VALUES (?,?,?)').run('A', pack.id, 'Synthetic A');
    const v = visit(),
      p = photo(v),
      path = uri();
    old
      .prepare('INSERT INTO visits VALUES (?,?,?,?,?,?,?,?)')
      .run(v.id, owner, v.sessionId, 'A', v.startedAt, v.confirmedAt, 'gps', null);
    old.prepare('INSERT INTO photos VALUES (?,?,?,?,?)').run(p.id, owner, v.id, path, p.createdAt);
    old.prepare('INSERT INTO restore_state VALUES (?,?,?,?,?)').run(owner, 1, 1, 1, 1);
    old
      .prepare('INSERT INTO restore_visits VALUES (?,?,?,?,?,?)')
      .run(owner, v.id, v.revision, JSON.stringify(v), 'applied', null);
    old
      .prepare('INSERT INTO restore_photos VALUES (?,?,?,?,?,?)')
      .run(owner, p.id, p.revision, JSON.stringify(p), 'applied', null);
    old.prepare('INSERT INTO settings VALUES (?,?)').run('active_owner', JSON.stringify(owner));
    return { old, v, p, path };
  }
  it('preserves old rows and cursors, enrolls only actual applied downloads as unchecked, then repairs without a reset', async () => {
    const { old, v, p, path } = oldDatabase();
    const userPhoto = photo(v, { revision: 2 }),
      userPath = uri();
    old
      .prepare('INSERT INTO photos VALUES (?,?,?,?,?)')
      .run(userPhoto.id, owner, v.id, userPath, userPhoto.createdAt);
    old
      .prepare('INSERT INTO restore_photos VALUES (?,?,?,?,?,?)')
      .run(owner, userPhoto.id, 2, JSON.stringify(userPhoto), 'existing', null);
    const tables = [
      'settings',
      'visits',
      'photos',
      'outbox',
      'photo_backup_metadata',
      'restore_photos',
      'restore_visits',
    ];
    const before = tables.map((t) => old.prepare('SELECT * FROM ' + t).all());
    const r = new Repository(adapter(old), owner);
    await r.initialize(pack, regions);
    expect(tables.map((t) => old.prepare('SELECT * FROM ' + t).all())).toEqual(before);
    expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 5 });
    expect(await r.restoration.state()).toMatchObject({
      visitCursor: 1,
      photoCursor: 1,
      visitScan: 1,
      photoScan: 1,
      verifyScan: 0,
      uncheckedPhotos: 1,
    });
    expect(await r.restoration.fileChecks()).toEqual([{ photo: p, uri: path }]);
    await r.restoration.recordFileCheck({ photo: p, uri: path }, 'damaged', current);
    expect(await r.restoration.completePhoto(p, uri(), current)).toBe(true);
    expect(old.prepare('SELECT uri FROM photos WHERE id=?').get(userPhoto.id)).toEqual({
      uri: userPath,
    });
    old.close();
  });
  it('rolls back table creation, new scan column and version if backfill fails', async () => {
    const { old } = oldDatabase(),
      connection = adapter(old),
      run = connection.run;
    const before = old.prepare('SELECT * FROM sqlite_master ORDER BY name').all();
    connection.run = async (sql, ...args) => {
      const result = await run(sql, ...args);
      if (sql.startsWith('INSERT INTO restore_files')) throw Error('synthetic backfill failure');
      return result;
    };
    await expect(new Repository(connection, owner).initialize(pack, regions)).rejects.toThrow(
      'backfill',
    );
    expect(old.prepare('SELECT * FROM sqlite_master ORDER BY name').all()).toEqual(before);
    expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
    old.close();
  });
  it('preserves unexpected new tables instead of silently treating them as verified provenance', async () => {
    const { old } = oldDatabase();
    old.exec(
      "CREATE TABLE restore_files (keep TEXT); INSERT INTO restore_files VALUES ('do not discard');",
    );
    await expect(new Repository(adapter(old), owner).initialize(pack, regions)).rejects.toThrow();
    expect(old.prepare('SELECT * FROM restore_files').all()).toEqual([{ keep: 'do not discard' }]);
    expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
    old.close();
  });
});
