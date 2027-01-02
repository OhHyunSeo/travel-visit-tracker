import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Repository } from '../src/storage/repository';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RestoreCoordinator } from '../src/services/restore';
import { pendingRestoreNotice } from '../src/ui/backupSummary';
import { RestoreClient, RestoreFileError } from '../src/services/restoreSync';
import type {
  RemotePhoto,
  RemoteVisit,
  RestoredPhotoFile,
  RestoredFileCondition,
} from '../src/storage/restore';
import { adapter, bytes, epoch, fixture, owner, session, visit, photo } from './restoreFixture';
let f: Awaited<ReturnType<typeof fixture>>;
let latest = { ...session },
  active = true,
  interrupt: () => void;
let visits: RemoteVisit[], photos: RemotePhoto[];
let failDownload = false;
const send = vi.fn<typeof fetch>();
const disposals = vi.fn();
const files = new Map<string, Uint8Array>();
const inspect = vi.fn(async (candidate: RestoredPhotoFile): Promise<RestoredFileCondition> => {
  const b = files.get(candidate.uri);
  return !b
    ? 'missing'
    : b.length !== candidate.photo.byteLength ||
        createHash('sha256').update(b).digest('hex') !== candidate.photo.sha256
      ? 'damaged'
      : 'valid';
});
const stage = vi.fn(async (p: RemotePhoto, b: Uint8Array) => {
  if (createHash('sha256').update(b).digest('hex') !== p.sha256)
    throw new RestoreFileError('invalid');
  const uri = `visit-photos/restored-${randomUUID()}.png`;
  files.set(uri, Uint8Array.from(b));
  return {
    uri,
    dispose: async (keep: boolean) => {
      disposals(keep);
      if (!keep) files.delete(uri);
    },
  };
});
let coordinator: RestoreCoordinator;
const consent = { ownerId: owner, token: session.token! };
function serve(list: { revision: number }[], after: number, key: string) {
  const items = list.filter((x) => x.revision > after).slice(0, 100);
  return new Response(
    JSON.stringify({
      [key]: items,
      cursor: items.at(-1)?.revision ?? after,
      hasMore: list.filter((x) => x.revision > after).length > 100,
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}
beforeEach(async () => {
  vi.clearAllMocks();
  files.clear();
  f = await fixture();
  latest = { ...session };
  active = true;
  failDownload = false;
  const v = visit();
  visits = [v];
  photos = [photo(v)];
  send.mockImplementation(async (input) => {
    const url = new URL(String(input));
    const after = Number(url.searchParams.get('after'));
    if (url.pathname === '/api/visits') return serve(visits, after, 'visits');
    if (url.pathname === '/api/visit-photos') return serve(photos, after, 'photos');
    if (failDownload) {
      failDownload = false;
      throw Error('connection lost');
    }
    return new Response(Uint8Array.from(bytes), {
      headers: { 'content-type': 'image/png', 'content-length': String(bytes.length) },
    });
  });
  coordinator = new RestoreCoordinator(
    () => latest,
    async () => f.repo,
    new RestoreClient(send),
    stage,
    inspect,
    () => active,
    (stop) => {
      interrupt = stop;
      return () => {};
    },
  );
});
afterEach(() => f.close());

describe('explicit recovery of one previously uploaded attachment', () => {
  async function uploaded(listed = true) {
    const p = photos[0];
    photos = [];
    await coordinator.run(consent);
    const uri = `visit-photos/${p.id}.png`;
    await f.repo.addPhoto({ id: p.id, visitId: p.visitId, createdAt: p.createdAt, uri });
    const [op] = await f.repo.pendingPhotoOperations();
    const repository = f.repo.restoration;
    expect(await repository.uploadedAttachment(p.id)).toBeNull();
    await f.repo.preparePhotoOperation(op, p);
    expect(await repository.uploadedAttachment(p.id)).toBeNull();
    await f.repo.acknowledgePhotoOperation(
      op,
      p,
      { acknowledgedId: op.id, photo: p },
      epoch + 500000,
    );
    photos = [p];
    if (listed) expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, checked: 0 });
    const attachment = await repository.uploadedAttachment(p.id);
    expect(attachment?.uri).toBe(uri);
    send.mockClear();
    return { ...consent, attachment: attachment! };
  }
  it.each([true, false])(
    'repairs only after confirmation and keeps sync cursors (listed %s)',
    async (listed) => {
      const chosen = await uploaded(listed);
      const { uri, photo: p } = chosen.attachment;
      files.set(uri, bytes);
      expect(await coordinator.run(chosen)).toMatchObject({ checked: 1, downloaded: 0 });
      expect(send).not.toHaveBeenCalled();
      const damaged = new Uint8Array(bytes.length).fill(7);
      files.set(uri, damaged);
      const before = await f.repo.restoration.state();
      expect(await coordinator.run(chosen)).toMatchObject({
        checked: 1,
        repaired: 1,
        downloaded: 1,
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await f.repo.restoration.state()).toEqual(before);
      const [fresh] = (await f.repo.snapshot(false)).photos;
      expect(fresh).toMatchObject({
        id: p.id,
        visitId: p.visitId,
        uri: expect.stringContaining('restored-'),
      });
      expect(files.get(fresh.uri)).toEqual(bytes);
      expect(files.get(uri)).toEqual(damaged);
      expect(await f.repo.restoration.uploadedAttachment(p.id)).toBeNull();
      expect(await coordinator.run(chosen)).toMatchObject({ downloaded: 0 });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, checked: 1 });
      await f.repo.restoration.rewindFileChecks(() => true);
      expect((await f.repo.restoration.fileChecks()).map((c) => c.uri)).toEqual([fresh.uri]);
      expect(await f.repo.pendingPhotoOperations()).toEqual([]);
      expect(f.db.prepare("SELECT uri FROM restore_files WHERE state='preserved'").get()).toEqual({
        uri,
      });
    },
  );
  it.each([true, false])(
    'checks a recovered copy on the first restore (listed %s)',
    async (listed) => {
      const chosen = await uploaded(listed);
      expect(await coordinator.run(chosen)).toMatchObject({ repaired: 1 });
      const [fresh] = (await f.repo.snapshot(false)).photos;
      files.delete(fresh.uri);
      expect(await coordinator.run(consent)).toMatchObject({ checked: 1, repaired: 1, pending: 0 });
      const [replacement] = (await f.repo.snapshot(false)).photos;
      expect(replacement.uri).not.toBe(fresh.uri);
      expect(files.get(replacement.uri)).toEqual(bytes);
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, checked: 1 });
    },
  );
  it.each([true, false])(
    'checks a lost copy after a parent deletion (listed %s)',
    async (listed) => {
      const chosen = await uploaded(listed);
      expect(await coordinator.run(chosen)).toMatchObject({ repaired: 1 });
      const local = photo(visits[0], { revision: 2 });
      await f.repo.addPhoto({
        id: local.id,
        visitId: local.visitId,
        createdAt: local.createdAt,
        uri: 'visit-photos/kept.png',
      });
      const cursor = (await f.repo.restoration.state()).photoCursor;
      files.clear();
      photos = [];
      visits[0] = { ...visits[0], revision: 2, deletedAt: epoch + 600000 };
      send.mockClear();
      expect(await coordinator.run(consent)).toMatchObject({ checked: 1, downloaded: 0 });
      expect(await f.repo.restoration.state()).toMatchObject({
        photoCursor: cursor,
        unavailablePhotoIds: [chosen.attachment.photo.id],
        damagedPhotos: 0,
        heldPhotoIds: [local.id],
        pendingPhotos: 0,
      });
      expect(send).toHaveBeenCalledTimes(2);
    },
  );
  it.each(['path', 'size'])(
    'isolates a mismatched upload receipt (%s) while applying unrelated visits',
    async (field) => {
      const chosen = await uploaded(false);
      expect(await coordinator.run(chosen)).toMatchObject({ repaired: 1 });
      const held = randomUUID();
      const uri = 'visit-photos/held.png';
      files.set(uri, bytes);
      await f.repo.addPhoto({ id: held, visitId: visits[0].id, createdAt: epoch + 450000, uri });
      const snapshot = await f.repo.snapshot(false);
      const original = new Map([...files].map(([path, data]) => [path, data.slice()]));
      const pending = await f.repo.pendingPhotoOperations();
      const id = chosen.attachment.photo.id;
      expect(
        f.db
          .prepare(
            field === 'path'
              ? 'UPDATE photo_backup_metadata SET original_path=NULL WHERE owner_id=? AND photo_id=?'
              : 'UPDATE photo_backup_metadata SET byte_length=byte_length+1 WHERE owner_id=? AND photo_id=?',
          )
          .run(owner, id).changes,
      ).toBe(1);
      photos = [];
      visits[0] = { ...visits[0], revision: 2, deletedAt: epoch + 600000 };
      visits.push(visit({ revision: 3 }));
      send.mockClear();
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await coordinator.run(consent);
        const after = await f.repo.snapshot(false);
        expect(after.visits.map((v) => v.id).sort()).toEqual(visits.map((v) => v.id).sort());
        expect(result.message).toContain('사진의 백업 정보를 확인할 수 없');
        expect(result).toMatchObject({ checked: 0, downloaded: 0, pending: 1 });
        expect(after.photos).toEqual(snapshot.photos);
        expect(files).toEqual(original);
        expect(await f.repo.pendingPhotoOperations()).toEqual(pending);
        expect(await f.repo.restoration.state()).toMatchObject({
          heldPhotoIds: [held],
          blocked: 1,
          pendingPhotos: 0,
          photoCursor: 0,
        });
      }
      expect(send.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/api/visits',
        '/api/visit-photos',
        '/api/visits',
        '/api/visit-photos',
      ]);
    },
  );
  it.each(['write', 'account'])(
    'rolls back the whole visit batch on %s failure during receipt import',
    async (failure) => {
      const chosen = await uploaded(false);
      expect(await coordinator.run(chosen)).toMatchObject({ repaired: 1 });
      await f.repo.addPhoto({
        id: randomUUID(),
        visitId: visits[0].id,
        createdAt: epoch + 450000,
        uri: 'visit-photos/held.png',
      });
      const before = await f.repo.snapshot(false);
      const restore = f.repo.restoration;
      const items = [
        visit({ revision: 2 }),
        { ...visits[0], revision: 3, deletedAt: epoch + 600000 },
      ];
      await restore.saveVisits(1, { items, cursor: 3, hasMore: false }, () => true);
      const queue = await restore.state();
      let current = true;
      const run = f.connection.run;
      const spy = vi.spyOn(f.connection, 'run').mockImplementation(async (sql, ...params) => {
        const result = await run(sql, ...params);
        if (sql.startsWith('INSERT INTO restore_photos')) {
          if (failure === 'write') throw Error('write failed');
          current = false;
        }
        return result;
      });
      await expect(restore.applyVisits(() => current)).rejects.toThrow();
      spy.mockRestore();
      expect(await restore.state()).toEqual(queue);
      expect(await f.repo.snapshot(false)).toEqual(before);
      expect(f.db.prepare('SELECT * FROM restore_photos').all()).toEqual([]);
      expect(await restore.applyVisits(() => true)).toMatchObject({
        applied: 1,
        unverifiedCopy: false,
      });
    },
  );
  it('keeps a photo that reappears while its backup is downloading', async () => {
    const chosen = await uploaded();
    const original = chosen.attachment.uri;
    send.mockImplementationOnce(async () => {
      files.set(original, bytes);
      return new Response(Uint8Array.from(bytes), { headers: { 'content-type': 'image/png' } });
    });
    expect(await coordinator.run(chosen)).toMatchObject({ repaired: 0, downloaded: 0 });
    expect(stage).toHaveBeenCalledTimes(1);
    expect(files.size).toBe(1);
    expect(files.get(original)).toEqual(bytes);
    expect((await f.repo.snapshot(false)).photos[0].uri).toBe(original);
    expect(await f.repo.restoration.uploadedAttachment(photos[0].id)).toEqual(chosen.attachment);
  });
  it('rejects a stale confirmation after deletion without any download', async () => {
    const chosen = await uploaded();
    await f.repo.deleteVisit(photos[0].visitId, randomUUID(), epoch + 600000);
    expect(await coordinator.run(chosen)).toMatchObject({ repaired: 0, downloaded: 0 });
    expect(send).not.toHaveBeenCalled();
    expect((await f.repo.snapshot(false)).visits).toEqual([]);
  });
  it('leaves a missing attachment untouched on network failure and a changed session', async () => {
    const chosen = await uploaded();
    failDownload = true;
    expect(await coordinator.run(chosen)).toMatchObject({ downloaded: 0 });
    expect(await f.repo.restoration.uploadedAttachment(photos[0].id)).toEqual(chosen.attachment);
    send.mockImplementationOnce(async () => {
      latest = { ...session, token: 'changed' };
      return new Response(Uint8Array.from(bytes), { headers: { 'content-type': 'image/png' } });
    });
    expect(await coordinator.run(chosen)).toMatchObject({ paused: true, downloaded: 0 });
    expect((await f.repo.snapshot(false)).photos[0].uri).toBe(chosen.attachment.uri);
    expect(files.size).toBe(0);
  });
  it('rejects stale receipts and rolls back a failed relink without losing the old URI', async () => {
    const chosen = await uploaded();
    f.db.exec(
      "CREATE TRIGGER fail_repair BEFORE INSERT ON restore_files BEGIN SELECT RAISE(ABORT, 'test'); END;",
    );
    expect(await coordinator.run(chosen)).toMatchObject({ downloaded: 0 });
    expect(files.size).toBe(0);
    expect((await f.repo.snapshot(false)).photos[0].uri).toBe(chosen.attachment.uri);
    f.db.exec("UPDATE photo_backup_metadata SET serialized_payload='{}'");
    expect(await coordinator.run(chosen)).toMatchObject({ downloaded: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
describe('manual restoration coordinator', () => {
  it.each(['/api/visits', '/api/visit-photos'])(
    'keeps a manual way back to a failed %s page even with no queued rows',
    async (path) => {
      const original = send.getMockImplementation()!;
      send.mockImplementation(async (...args) =>
        new URL(String(args[0])).pathname === path
          ? new Response(null, { status: 500 })
          : original(...args),
      );
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 0 });
      const reopened = new Repository(adapter(f.db), owner);
      const state = await reopened.restoration.state();
      expect(state).toMatchObject({
        listIncomplete: true,
        visitCursor: path === '/api/visits' ? 0 : visits[0].revision,
        pendingVisits: 0,
        pendingPhotos: 0,
      });
      expect(pendingRestoreNotice(session, owner, state)).toContain('목록');
      const other = new Repository(adapter(f.db), 'other');
      expect((await other.restoration.state()).listIncomplete).toBe(false);
      expect(pendingRestoreNotice(session, 'other', state)).toBeNull();
      expect(send).toHaveBeenCalledTimes(path === '/api/visits' ? 1 : 2);

      send.mockImplementation(original);
      send.mockClear();
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 0 });
      expect(new URL(String(send.mock.calls[0][0])).searchParams.get('after')).toBe(
        String(state.visitCursor),
      );
      expect((await reopened.restoration.state()).listIncomplete).toBe(false);
      expect(pendingRestoreNotice(session, owner, await reopened.restoration.state())).toBeNull();
      expect(stage).toHaveBeenCalledTimes(1);
    },
  );
  it('gets visits before photos, checks file bytes, and skips every file on a repeated run', async () => {
    expect(await coordinator.run(consent)).toMatchObject({
      downloaded: 1,
      pending: 0,
      paused: false,
    });
    expect(send.mock.calls.map((c) => new URL(String(c[0])).pathname)).toEqual([
      '/api/visits',
      '/api/visit-photos',
      photos[0].originalPath,
    ]);
    expect(disposals).toHaveBeenCalledWith(true);
    expect((await f.repo.snapshot(false)).photos).toHaveLength(1);
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 0 });
    expect(stage).toHaveBeenCalledTimes(1);
  });
  it('persists discovery and resumes after an interrupted download without advancing the scan', async () => {
    failDownload = true;
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 1 });
    expect(await f.repo.restoration.state()).toMatchObject({
      visitCursor: 1,
      photoCursor: 1,
      photoScan: 0,
    });
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 0 });
  });
  it('releases a stalled list request without advancing cursors and permits manual retry', async () => {
    vi.useFakeTimers();
    try {
      const original = send.getMockImplementation()!;
      send.mockImplementationOnce(() => new Promise(() => {}));
      const first = coordinator.run(consent);
      await vi.advanceTimersByTimeAsync(10000);
      expect(await first).toMatchObject({
        downloaded: 0,
        message: expect.stringContaining('복원 대기'),
      });
      expect(await f.repo.restoration.state()).toMatchObject({ visitCursor: 0, photoCursor: 0 });
      expect((await f.repo.snapshot(false)).visits).toHaveLength(0);
      expect(stage).not.toHaveBeenCalled();
      send.mockImplementation(original);
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps a stalled download queued, retries once and ignores bytes from the expired run', async () => {
    vi.useFakeTimers();
    try {
      const original = send.getMockImplementation()!;
      let finish!: (part: ReadableStreamReadResult<Uint8Array>) => void;
      const reader = {
        read: vi
          .fn<ReadableStreamDefaultReader<Uint8Array>['read']>()
          .mockResolvedValueOnce({ done: false, value: bytes.slice(0, 3) })
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finish = resolve;
              }),
          ),
        cancel: vi.fn(() => new Promise<void>(() => {})),
        releaseLock: vi.fn(),
      };
      send.mockImplementation(async (...args) =>
        String(args[0]).endsWith('/original')
          ? ({
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'image/png' }),
              body: { getReader: () => reader },
            } as unknown as Response)
          : original(...args),
      );
      const first = coordinator.run(consent);
      await vi.advanceTimersByTimeAsync(30000);
      expect(await first).toMatchObject({ downloaded: 0, pending: 1 });
      expect(await f.repo.restoration.state()).toMatchObject({
        visitCursor: 1,
        photoCursor: 1,
        photoScan: 0,
      });
      expect((await f.repo.snapshot(false)).photos).toHaveLength(0);
      expect(stage).not.toHaveBeenCalled();
      send.mockImplementation(original);
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 0 });
      finish({ done: false, value: bytes.slice(3) });
      await vi.advanceTimersByTimeAsync(0);
      expect(stage).toHaveBeenCalledTimes(1);
      expect((await f.repo.snapshot(false)).photos).toHaveLength(1);
      expect(await f.repo.restoration.state()).toMatchObject({ pendingPhotos: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['available', 'deleted'])(
    'skips one missing original and resumes when %s',
    async (next) => {
      const first = photos[0];
      visits.push(visit({ revision: 2 }));
      photos.push(photo(visits[1], { revision: 2 }));
      const original = send.getMockImplementation()!;
      send.mockImplementation(async (...args) =>
        String(args[0]).endsWith(first.originalPath)
          ? new Response(null, { status: 404 })
          : original(...args),
      );
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 1 });
      expect((await f.repo.snapshot(false)).photos.map((p) => p.id)).toEqual([photos[1].id]);
      expect(
        f.db.prepare('SELECT state,problem FROM restore_photos WHERE id=?').get(first.id),
      ).toEqual({ state: 'pending', problem: 'serverMissing' });
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 1 });
      send.mockImplementation(original);
      send.mockClear();
      if (next === 'deleted') visits[0] = { ...visits[0], revision: 3, deletedAt: epoch + 600000 };
      const expected = next === 'deleted' ? 0 : 1;
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: expected, pending: 0 });
      expect(send).toHaveBeenCalledTimes(2 + expected);
      expect(stage).toHaveBeenCalledTimes(1 + expected);
    },
  );
  it.each([401, 500])('keeps the queue and stops on an original HTTP %s', async (status) => {
    photos.push(photo(visits[0], { revision: 2 }));
    const original = send.getMockImplementation()!;
    send.mockImplementation(async (...args) =>
      String(args[0]).endsWith(photos[0].originalPath)
        ? new Response(null, { status })
        : original(...args),
    );
    const result = await coordinator.run(consent);
    expect(result).toMatchObject({ downloaded: 0, pending: 2 });
    expect(!!result.needsLogin).toBe(status === 401);
    expect((await f.repo.restoration.state()).listIncomplete).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
  });
  it('reports only 404s still pending after a local deletion during download', async () => {
    visits.push(visit({ revision: 2 }));
    photos.push(photo(visits[1], { revision: 2 }));
    const original = send.getMockImplementation()!;
    send.mockImplementation(async (...args) => {
      const i = photos.findIndex((p) => String(args[0]).endsWith(p.originalPath));
      if (i < 0) return original(...args);
      if (i === 0) await f.repo.deleteVisit(visits[0].id, randomUUID(), epoch + 600000);
      return new Response(null, { status: 404 });
    });
    const result = await coordinator.run(consent);
    expect(result.pending).toBe(1);
    expect(result.message).toContain('서버에서 찾지 못한 사진 1장');
  });
  async function prepareHeldPhoto() {
    visits.push(visit({ revision: 2 }));
    photos = [];
    await coordinator.run(consent);
    const local = photo(visits[1]);
    await f.repo.addPhoto({
      id: local.id,
      visitId: local.visitId,
      createdAt: local.createdAt,
      uri: 'visit-photos/kept.png',
    });
    visits[1] = { ...visits[1], revision: 3, deletedAt: epoch + 600000 };
    send.mockClear();
    return local.id;
  }
  const originals = () =>
    send.mock.calls
      .map(([url]) => new URL(String(url)).pathname)
      .filter((path) => path.endsWith('/original'));
  it.each([false, true])(
    'counts invalid file responses toward the request cap and continues next time (held %s)',
    async (held) => {
      if (held) await prepareHeldPhoto();
      photos = Array.from({ length: 21 }, (_, i) => photo(visits[0], { revision: i + 1 }));
      photos.slice(0, 20).forEach((p) => {
        p.sha256 = 'f'.repeat(64);
      });
      const paths = photos.map((p) => p.originalPath);
      const first = await coordinator.run(consent);
      expect(first).toMatchObject({ downloaded: 0, pending: held ? 22 : 21 });
      expect(originals()).toEqual(paths.slice(0, 20));
      expect(files.size).toBe(0);
      expect(await f.repo.restoration.state()).toMatchObject({
        pendingPhotos: 21,
        blockedPhotos: 20,
        photoScan: 20,
      });
      send.mockClear();
      const second = await coordinator.run(consent);
      expect(second).toMatchObject({ downloaded: 1, pending: held ? 21 : 20 });
      expect(originals()).toEqual([paths[20], ...paths.slice(0, 19)]);
      expect(files.size).toBe(1);
      expect((await f.repo.snapshot(false)).photos.map((p) => p.id)).toContain(photos[20].id);

      expect(first.message).toContain('원본 요청 20회 한도');
      expect(first.message).toContain('사진 0장을 저장했습니다');
      expect(first.message).toContain('사진 20장은 서버 정보와 맞지 않아');
      expect(first.message).toContain('이번에 요청하지 않은 사진 1장');
      expect(first.message).toContain('‘기록 복원하기’를 다시 눌러');
      expect(first.message).not.toContain('겹치는 기록');
      expect(first.message.includes('전송 대기 사진 1장')).toBe(held);
      expect(second.message).toContain('사진 19장은 서버 정보와 맞지 않아');
      expect(second.message).toContain('이전에 서버 정보와 맞지 않았던 사진 1장');
      expect(second.message).not.toContain('이번에 요청하지 않은');
    },
  );
  it.each([false, true])(
    'reports a previous invalid file skipped by the next request cap (held %s)',
    async (held) => {
      const heldPhotoIds = held ? [await prepareHeldPhoto()] : [];
      const uploads = await f.repo.pendingPhotoOperations();
      photos = Array.from({ length: 40 }, (_, i) => photo(visits[0], { revision: i + 1 }));
      const paths = photos.map((p) => p.originalPath);
      const original = send.getMockImplementation()!;
      send.mockImplementation(async (...args) =>
        String(args[0]).endsWith(paths[0]) ? new Response('invalid') : original(...args),
      );
      const first = await coordinator.run(consent);
      expect(originals()).toEqual(paths.slice(0, 20));
      expect(first).toMatchObject({ downloaded: 19, pending: held ? 22 : 21 });
      expect(first.message).toContain('사진 1장은 서버 정보와 맞지 않아');
      expect(first.message).toContain('이번에 요청하지 않은 사진 20장');
      expect(first.message).not.toContain('이전에 서버 정보와 맞지 않았던');
      expect(await f.repo.restoration.state()).toMatchObject({
        photoScan: 20,
        pendingPhotos: 21,
        blockedPhotos: 1,
        invalidPhotoIds: [photos[0].id],
        heldPhotoIds,
      });

      send.mockImplementation(original);
      send.mockClear();
      const second = await coordinator.run(consent);
      expect(originals()).toEqual(paths.slice(20));
      expect(second).toMatchObject({ downloaded: 20, pending: held ? 2 : 1 });
      expect(await f.repo.restoration.state()).toMatchObject({
        photoScan: 40,
        pendingPhotos: 1,
        blockedPhotos: 1,
        invalidPhotoIds: [photos[0].id],
        heldPhotoIds,
      });
      send.mockClear();
      const third = await coordinator.run(consent);
      expect(originals()).toEqual([paths[0]]);
      expect(third).toMatchObject({ downloaded: 1, pending: held ? 1 : 0 });
      expect(await f.repo.restoration.state()).toMatchObject({
        pendingPhotos: 0,
        blockedPhotos: 0,
        invalidPhotoIds: [],
        heldPhotoIds,
      });
      expect(files.size).toBe(40);
      expect(await f.repo.pendingPhotoOperations()).toEqual(uploads);
      expect(second.message.includes('전송 대기 사진 1장')).toBe(held);
      expect(second.message).not.toContain('겹치는 기록');
      expect(second.message).not.toContain('이번에 요청하지 않은');
      expect(second.message).toContain('원본 요청 20회 한도');
      expect(second.message).toContain('이전에 서버 정보와 맞지 않았던 사진 1장');
      expect(second.message).toContain('‘기록 복원하기’를 다시 눌러');
      expect(third.message).not.toContain('이전에 서버 정보와 맞지 않았던');
    },
  );
  it.each([false, true])(
    'counts invalid file responses without claiming untouched photos at the exact cap (404 %s)',
    async (missing) => {
      photos = Array.from({ length: 20 }, (_, i) => photo(visits[0], { revision: i + 1 }));
      const original = send.getMockImplementation()!;
      send.mockImplementation(async (...args) => {
        const url = String(args[0]);
        if (!url.endsWith('/original')) return original(...args);
        if (missing && url.endsWith(photos[19].originalPath))
          return new Response(null, { status: 404 });
        return new Response('invalid');
      });
      const result = await coordinator.run(consent);
      expect(result).toMatchObject({ downloaded: 0, pending: 20 });
      expect(stage).not.toHaveBeenCalled();
      expect(result.message).toContain(`사진 ${missing ? 19 : 20}장은 서버 정보와 맞지 않아`);
      expect(result.message.includes('서버에서 찾지 못한 사진 1장')).toBe(missing);
      expect(result.message).not.toContain('이번에 요청하지 않은');
      expect(result.message).not.toContain('겹치는 기록');
    },
  );
  it('retires repairs on page one even when the next visit page fails', async () => {
    visits.push(visit({ revision: 2 }));
    photos.push(photo(visits[1], { revision: 2 }));
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 2 });
    files.clear();
    failDownload = true;
    await coordinator.run(consent);
    expect(await f.repo.restoration.state()).toMatchObject({ queuedRepairs: 2 });
    const held = randomUUID();
    await f.repo.addPhoto({
      id: held,
      visitId: visits[0].id,
      createdAt: epoch + 450000,
      uri: 'visit-photos/held.png',
    });
    const upload = await f.repo.pendingPhotoOperations();
    visits[0] = { ...visits[0], revision: 3, deletedAt: epoch + 600000 };
    visits.push(...Array.from({ length: 100 }, (_, i) => visit({ revision: i + 4 })));
    const original = send.getMockImplementation()!;
    send
      .mockImplementationOnce(original)
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    send.mockClear();
    await coordinator.run(consent);
    expect(send).toHaveBeenCalledTimes(2);
    expect(String(send.mock.calls[1][0])).toContain('after=102');
    const counts = {
      visitCursor: 102,
      heldPhotoIds: [held],
      serverDeletedVisitIds: [visits[0].id],
      pendingPhotos: 1,
      queuedRepairs: 1,
      damagedPhotos: 1,
      unavailablePhotos: 1,
      unavailablePhotoIds: [photos[0].id],
    };
    expect(await f.repo.restoration.state()).toMatchObject(counts);
    const db = new DatabaseSync(f.path);
    try {
      const reopened = new Repository(adapter(db), owner);
      expect(await reopened.restoration.state()).toMatchObject(counts);
    } finally {
      db.close();
    }
    send.mockClear();
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1 });
    expect(String(send.mock.calls[0][0])).toContain('after=102');
    expect(
      send.mock.calls
        .map(([url]) => new URL(String(url)).pathname)
        .filter((path) => path.endsWith('/original')),
    ).toEqual([photos[1].originalPath]);
    expect(await f.repo.pendingPhotoOperations()).toEqual(upload);
  });
  it.each([0, 1])('separates held and repairable copies with deleted index %s', async (idx) => {
    visits.push(visit({ revision: 2 }));
    photos.push(photo(visits[1], { revision: 2 }));
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 2 });
    const local = photo(visits[idx], { revision: 3 });
    await f.repo.addPhoto({
      id: local.id,
      visitId: local.visitId,
      createdAt: local.createdAt,
      uri: 'visit-photos/kept.png',
    });
    visits[idx] = { ...visits[idx], revision: 3, deletedAt: epoch + 600000 };
    files.clear();
    const original = send.getMockImplementation()!;
    send.mockImplementation(async (...args) =>
      String(args[0]).endsWith(photos[1 - idx].originalPath)
        ? new Response(null, { status: 500 })
        : original(...args),
    );
    await coordinator.run(consent);
    send.mockImplementation(original);
    const mixed = await f.repo.restoration.state();
    expect(mixed).toMatchObject({
      heldPhotoIds: [local.id],
      unavailablePhotos: 1,
      pendingPhotos: 1,
      damagedPhotos: 1,
    });
    expect(pendingRestoreNotice(session, owner, mixed)).toContain('다시 받을 사진 1장');
    expect(await coordinator.run(consent)).toMatchObject({ repaired: 1 });
    const state = await f.repo.restoration.state();
    expect(state).toMatchObject({ unavailablePhotos: 1, damagedPhotos: 0, pendingPhotos: 0 });
    const notice = pendingRestoreNotice(session, owner, state);
    expect(notice).toContain('서버에서 방문이 삭제되어 사진 1장은 다시 받을 수 없습니다.');
    expect(notice).not.toContain('다시 받을 사진');
    expect((await f.repo.pendingPhotoOperations()).map((op) => op.entityId)).toEqual([local.id]);
  });
  it('limits new files to 20 and resumes the remainder on the next explicit run', async () => {
    photos = Array.from({ length: 21 }, (_, i) => photo(visits[0], { revision: i + 1 }));
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 20, pending: 1 });
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 0 });
    expect(stage).toHaveBeenCalledTimes(21);
  });
  it('retains invalid bytes in the queue while allowing a later valid photo to progress', async () => {
    const good = photo(visits[0], { revision: 2 });
    photos[0].sha256 = 'f'.repeat(64);
    photos.push(good);
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 1 });
    expect(await f.repo.restoration.state()).toMatchObject({ blocked: 1, photoScan: 2 });
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 1 });
  });
  it('does not let unknown parents at the start of the queue starve later photos', async () => {
    const unknown = visit();
    photos = Array.from({ length: 101 }, (_, i) => photo(unknown, { revision: i + 1 }));
    photos.push(photo(visits[0], { revision: 102 }));
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 1, pending: 101 });
    expect(await f.repo.restoration.state()).toMatchObject({ blocked: 101 });
  });
  it.each(['account', 'token', 'background'])(
    'does not stage downloaded data after %s changes',
    async (kind) => {
      const original = send.getMockImplementation()!;
      send.mockImplementation(async (...args) => {
        const response = await original(...args);
        if (String(args[0]).endsWith('/original')) {
          if (kind === 'account') latest = { ...session, user: { ...session.user, id: 2 } };
          else if (kind === 'token') latest = { ...session, token: 'new-token' };
          else active = false;
        }
        return response;
      });
      expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, paused: true });
      expect(stage).not.toHaveBeenCalled();
      expect(f.db.prepare('SELECT * FROM photos').all()).toHaveLength(0);
    },
  );
  it('latches an interruption even when the app returns to the foreground before download completes', async () => {
    const original = send.getMockImplementation()!;
    send.mockImplementation(async (...args) => {
      const response = await original(...args);
      if (String(args[0]).endsWith('/original')) {
        active = false;
        interrupt();
        active = true;
      }
      return response;
    });
    expect(await coordinator.run(consent)).toMatchObject({ paused: true, downloaded: 0 });
    expect(stage).not.toHaveBeenCalled();
  });
  it('removes only the newly staged file if the account changes before registration', async () => {
    const original = stage.getMockImplementation()!;
    stage.mockImplementationOnce(async (...args) => {
      const file = await original(...args);
      latest = { ...session, token: 'changed' };
      return file;
    });
    expect(await coordinator.run(consent)).toMatchObject({ paused: true, downloaded: 0 });
    expect(disposals).toHaveBeenCalledWith(false);
  });
  it('keeps a committed file when the SQL response is lost', async () => {
    const complete = f.repo.restoration.completePhoto.bind(f.repo.restoration);
    vi.spyOn(f.repo.restoration, 'completePhoto').mockImplementationOnce(async (...args) => {
      await complete(...args);
      throw Error('lost commit response');
    });
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 0 });
    expect(disposals).toHaveBeenCalledWith(true);
    expect(f.db.prepare('SELECT * FROM photos').all()).toHaveLength(1);
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 0 });
    expect(stage).toHaveBeenCalledTimes(1);
  });
  it('preserves the staged file when SQL outcome and reference lookup are both uncertain', async () => {
    vi.spyOn(f.repo.restoration, 'completePhoto').mockRejectedValueOnce(Error('uncertain commit'));
    vi.spyOn(f.repo.restoration, 'fileReferenced').mockRejectedValueOnce(
      Error('database unavailable'),
    );
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 1 });
    expect(disposals).toHaveBeenCalledWith(true);
  });
  it('reflects a later server tombstone without deleting a downloaded attachment', async () => {
    await coordinator.run(consent);
    visits[0] = { ...visits[0], revision: 2, deletedAt: epoch + 500000 };
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 0 });
    expect((await f.repo.snapshot(false)).visits).toHaveLength(0);
    expect(f.db.prepare('SELECT * FROM photos').all()).toHaveLength(1);
  });
  it('retires a pending download when its visit is deleted even if the next photo list fails', async () => {
    failDownload = true;
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 1 });
    visits[0] = { ...visits[0], revision: 2, deletedAt: epoch + 500000 };
    send
      .mockImplementationOnce(async () => serve(visits, 1, 'visits'))
      .mockRejectedValueOnce(Error('interrupted photo list'));
    const result = await coordinator.run(consent);
    expect(result.message).toMatch(/서버|복원/);
    expect(result.pending).toBe(0);
    const state = await f.repo.restoration.state();
    expect(state).toMatchObject({ visitCursor: 2, photoCursor: 1, pendingPhotos: 0, blocked: 0 });
    // The list is incomplete, but the deleted photo is no longer a pending item.
    const notice = pendingRestoreNotice(session, owner, state);
    expect(notice).toContain('목록');
    expect(notice).not.toMatch(/복원 대기|1장/);
    expect((await f.repo.snapshot(false)).visits).toEqual([]);
    expect(await f.repo.restoration.nextPhotos()).toEqual([]);
    expect(stage).not.toHaveBeenCalled();
  });
  it('rejects stale consent and coalesces only the same current account', async () => {
    expect(await coordinator.run({ ...consent, token: 'wrong' })).toMatchObject({
      ownerId: null,
      paused: true,
    });
    expect(send).not.toHaveBeenCalled();
    expect((await f.repo.restoration.state()).listIncomplete).toBe(false);
    const first = coordinator.run(consent),
      second = coordinator.run(consent);
    expect(second).toBe(first);
    await first;
  });
});
describe('bounded authenticated downloads', () => {
  it.each([
    { headers: { 'content-type': 'image/jpeg' }, data: bytes },
    { headers: { 'content-type': 'image/png', 'content-length': '999' }, data: bytes },
    { headers: { 'content-type': 'image/png' }, data: new Uint8Array(bytes.length + 1) },
    { headers: { 'content-type': 'image/png' }, data: bytes.slice(0, 3) },
  ])(
    'rejects incorrect MIME, declared size, stream overflow or truncation',
    async ({ headers, data }) => {
      const p = photos[0];
      const transport = vi.fn<typeof fetch>(
        async () =>
          new Response(Uint8Array.from(data), { headers: headers as Record<string, string> }),
      );
      await expect(new RestoreClient(transport).download(session, p)).rejects.toMatchObject({
        reason: 'invalid',
      });
      expect(transport.mock.calls[0][1]).toMatchObject({
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        headers: { Authorization: `Bearer ${session.token}` },
      });
    },
  );
  it('bounds list response bytes and hides server response bodies', async () => {
    await expect(
      new RestoreClient(async () => new Response(' '.repeat(262145))).visits(session, 0),
    ).rejects.toThrow('서버 연결');
    await expect(
      new RestoreClient(
        async () => new Response('sensitive server diagnostics', { status: 401 }),
      ).visits(session, 0),
    ).rejects.toMatchObject({ status: 401, message: expect.not.stringContaining('sensitive') });
  });
  it('never contacts a foreign/insecure origin or accepts a redirect body', async () => {
    const transport = vi.fn<typeof fetch>(async () => new Response(null, { status: 302 }));
    await expect(
      new RestoreClient(transport).download(
        { ...session, apiUrl: 'http://outside.test' },
        photos[0],
      ),
    ).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    await expect(new RestoreClient(transport).download(session, photos[0])).rejects.toMatchObject({
      status: 302,
    });
  });
});

describe('rechecking and repairing already restored photos', () => {
  it.each(['zero', 'same-size-corruption', 'missing'])(
    'recovers a %s file into a new verified path and preserves the old bytes/path',
    async (kind) => {
      await coordinator.run(consent);
      const original = (await f.repo.snapshot(false)).photos[0].uri;
      if (kind === 'missing') files.delete(original);
      else
        files.set(
          original,
          kind === 'zero' ? new Uint8Array() : new Uint8Array(bytes.length).fill(7),
        );
      const oldBytes = files.get(original);
      expect(await coordinator.run(consent)).toMatchObject({
        checked: 1,
        downloaded: 1,
        repaired: 1,
        pending: 0,
        paused: false,
      });
      const restored = (await f.repo.snapshot(false)).photos[0];
      expect(restored.uri).not.toBe(original);
      expect(files.get(restored.uri)).toEqual(bytes);
      expect(files.get(original)).toEqual(oldBytes);
      expect(await coordinator.run(consent)).toMatchObject({
        checked: 1,
        downloaded: 0,
        repaired: 0,
      });
    },
  );
  it('keeps the old bytes and durable repair queue when network or storage fails, then retries', async () => {
    await coordinator.run(consent);
    const original = (await f.repo.snapshot(false)).photos[0].uri;
    files.set(original, new Uint8Array());
    failDownload = true;
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 1 });
    const state = await f.repo.restoration.state();
    expect(state).toMatchObject({ damagedPhotos: 1, pendingPhotos: 1 });
    expect(pendingRestoreNotice(session, owner, state)).toBe('복원 대기 · 다시 받을 사진 1장');
    stage.mockRejectedValueOnce(new RestoreFileError('storage'));
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, pending: 1 });
    expect(files.get(original)).toEqual(new Uint8Array());
    expect(await coordinator.run(consent)).toMatchObject({
      repaired: 1,
      downloaded: 1,
      pending: 0,
    });
    const finished = await f.repo.restoration.state();
    expect(finished).toMatchObject({ damagedPhotos: 0, pendingPhotos: 0, queuedRepairs: 0 });
    expect(pendingRestoreNotice(session, owner, finished)).toBeNull();
  });
  it('does not claim a healthy file is damaged after an unreadable-file or crypto/storage error', async () => {
    await coordinator.run(consent);
    inspect.mockRejectedValueOnce(new RestoreFileError('storage'));
    expect(await coordinator.run(consent)).toMatchObject({ downloaded: 0, repaired: 0 });
    expect(await f.repo.restoration.state()).toMatchObject({ damagedPhotos: 0, pendingPhotos: 0 });
    expect(stage).toHaveBeenCalledTimes(1);
  });
  it('keeps bounded checks fair across more than 20 existing photos', async () => {
    photos = Array.from({ length: 25 }, (_, i) => photo(visits[0], { revision: i + 1 }));
    await coordinator.run(consent);
    await coordinator.run(consent);
    const target = (await f.repo.snapshot(false)).photos.find((p) => p.id === photos[24].id)!;
    files.set(target.uri, new Uint8Array());
    const result = await coordinator.run(consent);
    expect(result).toMatchObject({ checked: 20, repaired: 1, pending: 0 });
    expect(inspect.mock.calls.length).toBe(40);
  });
  it('never relinks a repair if the token changes after staging, and a new explicit run resumes', async () => {
    await coordinator.run(consent);
    const original = (await f.repo.snapshot(false)).photos[0].uri;
    files.set(original, new Uint8Array());
    const prepare = stage.getMockImplementation()!;
    stage.mockImplementationOnce(async (...args) => {
      const file = await prepare(...args);
      latest = { ...session, token: 'different' };
      return file;
    });
    expect(await coordinator.run(consent)).toMatchObject({ paused: true, repaired: 0 });
    expect((await f.repo.snapshot(false)).photos[0].uri).toBe(original);
    latest = { ...session };
    expect(await coordinator.run(consent)).toMatchObject({ repaired: 1, pending: 0 });
  });
});

it('persists a bounded integrity scan and reports unchecked migrated files instead of full completion', async () => {
  photos = Array.from({ length: 40 }, (_, i) => photo(visits[0], { revision: i + 1 }));
  await coordinator.run(consent);
  await coordinator.run(consent);
  f.db.exec("UPDATE restore_files SET state='unchecked';UPDATE restore_state SET verify_scan=0");
  const first = await coordinator.run(consent);
  expect(first).toMatchObject({ checked: 20, downloaded: 0 });
  expect(first.message).toContain('20개는 다음 실행');
  const state = await f.repo.restoration.state();
  expect(state).toMatchObject({
    uncheckedPhotos: 20,
    verifyScan: 20,
    pendingPhotos: 0,
    pendingVisits: 0,
  });
  expect(pendingRestoreNotice(session, owner, state)).toBe('받은 사진 20장 점검 대기');
  expect(await coordinator.run(consent)).toMatchObject({ checked: 20, downloaded: 0 });
  expect(await f.repo.restoration.state()).toMatchObject({ uncheckedPhotos: 0 });
  expect(pendingRestoreNotice(session, owner, await f.repo.restoration.state())).toBeNull();
});
