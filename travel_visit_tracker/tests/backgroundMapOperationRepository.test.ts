import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { regions } from '../src/data/regions';
import { createBackgroundMapPackMetadata } from '../src/domain/backgroundMapPack';
import { planBackgroundMap } from '../src/domain/backgroundMapPlan';
import {
  recoverBackgroundMapOperation,
  prepareInactiveBackgroundMapPack,
  removeBoundBackgroundMapPack,
  registerPreparedBackgroundMapStyle,
  validatePreparedBackgroundMapDownload,
  type BackgroundMapRequestScope,
} from '../src/services/backgroundMapOperation';
import {
  discardUnboundBackgroundMapReplacement,
  prepareInactiveReplacementPack,
  publishBackgroundMapReplacement,
  replacementBackgroundMapStore,
  retiredBackgroundMapStore,
} from '../src/services/backgroundMapReplacement';
import { BackgroundMapOperationRepository } from '../src/storage/backgroundMapOperationRepository';
import type { SqlConnection, SqlValue } from '../src/storage/repository';

const packId = '1b433638-83b7-4d7b-ae95-63c41f70abcd';
const otherId = '2b433638-83b7-4d7b-ae95-63c41f70abcd';
const plan = planBackgroundMap(regions[0].id, {
  styleSha256: 'a'.repeat(64),
  tileVersion: '20261028_120000_pt',
});
const metadata = createBackgroundMapPackMetadata(plan, {
  operationId: '3b433638-83b7-4d7b-ae95-63c41f70abcd',
  tileJsonSha256: 'b'.repeat(64),
  localStyleSha256: 'c'.repeat(64),
});
const newerPlan = planBackgroundMap(regions[0].id, {
  ...plan.revision, tileVersion: '20261029_120000_pt',
});
const replacementMetadata = createBackgroundMapPackMetadata(newerPlan, {
  operationId: '4b433638-83b7-4d7b-ae95-63c41f70abcd',
  tileJsonSha256: 'd'.repeat(64),
  localStyleSha256: 'e'.repeat(64),
});

function adapter(db: DatabaseSync): SqlConnection {
  return {
    exec: async (sql) => db.exec(sql),
    run: async (sql, ...params) => ({ changes: Number(db.prepare(sql).run(...params).changes) }),
    first: async <T>(sql: string, ...params: SqlValue[]) =>
      (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>(sql: string, ...params: SqlValue[]) => db.prepare(sql).all(...params) as T[],
  };
}

let directory: string;
let path: string;
let db: DatabaseSync;
let repository: BackgroundMapOperationRepository;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'trip-painting-map-operation-'));
  path = join(directory, 'maps.sqlite');
  db = new DatabaseSync(path);
  repository = new BackgroundMapOperationRepository(adapter(db));
  await repository.initialize();
});

afterEach(() => {
  db.close();
  rmSync(directory, { force: true, recursive: true });
});

describe('saved background map operation', () => {
  it('upgrades an older saved pack without clearing its metadata or requiring a style', async () => {
    db.exec('DROP TABLE background_map_operation');
    db.exec(
      'CREATE TABLE background_map_operation(slot INTEGER PRIMARY KEY, metadata TEXT NOT NULL, pack_id TEXT)',
    );
    db.prepare('INSERT INTO background_map_operation VALUES (1, ?, ?)').run(
      JSON.stringify(metadata),
      packId,
    );
    await repository.initialize();
    await repository.initialize();
    expect(await repository.current()).toEqual({ metadata, packId });
    expect(await repository.styleForPack(packId)).toBeNull();
    expect(await repository.bindPack(metadata, packId)).toBe(true);
  });

  it('saves the style together with the winning operation and reads only the bound pack', async () => {
    const styleJson = '{"version":8,"sources":{},"layers":[]}';
    expect(await repository.prepare(metadata, styleJson)).toBe(true);
    expect(await repository.prepare({ ...metadata, operationId: otherId }, '{}')).toBe(false);
    expect(await repository.styleForPack(packId)).toBeNull();
    expect(await repository.bindPack(metadata, packId)).toBe(true);
    expect(await repository.styleForPack(otherId)).toBeNull();
    expect(await repository.styleForPack(packId)).toEqual({ metadata, styleJson });
  });

  it('clears only an exact SDK binding and leaves unrelated SQLite records intact', async () => {
    db.exec("CREATE TABLE kept (label TEXT); INSERT INTO kept VALUES ('original')");
    const styleJson = '{"version":8}';
    expect(await repository.prepare(metadata, styleJson)).toBe(true);
    expect(await repository.bindPack(metadata, packId)).toBe(true);
    expect(await repository.clearRemovedPack(metadata, otherId, styleJson)).toBe(false);
    expect(await repository.clearRemovedPack(metadata, packId, '{}')).toBe(false);
    expect(await repository.clearRemovedPack({ ...metadata, operationId: otherId }, packId, styleJson)).toBe(false);
    expect(await repository.current()).toEqual({ metadata, packId });
    expect(await repository.reservePackRemoval({ metadata, packId, styleJson })).toBe(true);
    expect(await repository.clearRemovedPack(metadata, packId, styleJson)).toBe(true);
    expect(await repository.current()).toBeNull();
    expect(db.prepare('SELECT label FROM kept').get()).toEqual({ label: 'original' });
  });

  it('retains the active version through replacement preparation, restart and a rejected publication', async () => {
    const active = { metadata, packId, styleJson: '{"version":8,"name":"old"}' };
    const candidate = { metadata: replacementMetadata, packId: otherId, styleJson: '{"version":8,"name":"new"}' };
    await repository.prepare(metadata, active.styleJson);
    await repository.bindPack(metadata, packId);
    expect(await repository.stageReplacement(active, replacementMetadata, candidate.styleJson)).toBe(true);
    expect(await repository.styleForPack(otherId)).toBeNull();
    let packs = [{ id: packId, bounds: plan.bounds, metadata }];
    await expect(prepareInactiveBackgroundMapPack(replacementBackgroundMapStore(repository), async () => packs, async () => {
      packs = [...packs, { id: otherId, bounds: newerPlan.bounds, metadata: replacementMetadata }];
      return { kind: 'prepared', packId: otherId };
    })).resolves.toEqual({ kind: 'prepared', packId: otherId });

    db.close();
    db = new DatabaseSync(path);
    repository = new BackgroundMapOperationRepository(adapter(db));
    expect(await repository.replacement()).toEqual(candidate);
    expect(await repository.current()).toEqual({ metadata, packId });
    expect(await publishBackgroundMapReplacement(repository, async () => packs, async () => false)).toBe(false);
    expect(await repository.current()).toEqual({ metadata, packId });

    db.exec(`CREATE TRIGGER reject_publication BEFORE UPDATE ON background_map_operation
      WHEN NEW.metadata != OLD.metadata BEGIN SELECT RAISE(ABORT, 'write interrupted'); END`);
    await expect(publishBackgroundMapReplacement(repository, async () => packs, async () => true))
      .rejects.toThrow('write interrupted');
    expect(await repository.replacement()).toEqual(candidate);
    expect(await repository.current()).toEqual({ metadata, packId });
    db.exec('DROP TRIGGER reject_publication');

    expect(await publishBackgroundMapReplacement(repository, async () => packs, async (checked) => {
      expect(checked).toEqual(candidate);
      return true;
    })).toBe(true);
    expect(await repository.current()).toEqual({ metadata: replacementMetadata, packId: otherId });
    expect(await repository.replacement()).toBeNull();
    expect(await repository.styleForPack(otherId)).toEqual({ metadata: replacementMetadata, styleJson: candidate.styleJson });
    expect(packs.map((pack) => pack.id)).toEqual([packId, otherId]);
  });

  it('prevents removal and staging from winning on different SQLite connections', async () => {
    const active = { metadata, packId, styleJson: '{"version":8}' };
    await repository.prepare(metadata, active.styleJson);
    await repository.bindPack(metadata, packId);
    const other = new DatabaseSync(path);
    try {
      const second = new BackgroundMapOperationRepository(adapter(other));
      expect(await repository.reservePackRemoval(active)).toBe(true);
      expect(await second.stageReplacement(active, replacementMetadata, '{}')).toBe(false);
      expect(await repository.reservePackRemoval(active)).toBe(true);
      expect(await repository.clearRemovedPack(metadata, packId, active.styleJson)).toBe(true);
      expect(await repository.prepare(metadata, active.styleJson)).toBe(true);
      expect(await repository.bindPack(metadata, packId)).toBe(true);
      expect(await second.stageReplacement(active, { ...metadata, operationId: replacementMetadata.operationId }, '{}')).toBe(false);
      expect(await second.stageReplacement(active, replacementMetadata, '{}')).toBe(true);
      expect(await repository.reservePackRemoval(active)).toBe(false);
      expect(await repository.clearRemovedPack(metadata, packId, active.styleJson)).toBe(false);
      expect(await repository.current()).toEqual({ metadata, packId });
    } finally {
      other.close();
    }
  });

  it('keeps the displayed map when discarding a bound replacement, including after an uncertain reply', async () => {
    const active = { metadata, packId, styleJson: '{"version":8,"name":"old"}' };
    const candidate = { metadata: replacementMetadata, packId: otherId, styleJson: '{"version":8,"name":"new"}' };
    let packs = [
      { id: packId, bounds: plan.bounds, metadata },
      { id: otherId, bounds: newerPlan.bounds, metadata: replacementMetadata },
    ];
    const listPacks = async () => packs;
    const digestStyle = async () => replacementMetadata.localStyleSha256;
    await repository.prepare(metadata, active.styleJson);
    await repository.bindPack(metadata, packId);
    await repository.stageReplacement(active, replacementMetadata, candidate.styleJson);
    await repository.bindReplacementPack(active, candidate, otherId);

    const view = replacementBackgroundMapStore(repository, true);
    await expect(removeBoundBackgroundMapPack(view, packId, listPacks, digestStyle, async () => {
      throw new Error('the old pack must never be removed for this selection');
    })).resolves.toEqual({ kind: 'conflict' });

    await expect(removeBoundBackgroundMapPack(view, otherId, listPacks, digestStyle, async (id, style, raw) => {
      expect([id, style, raw]).toEqual([otherId, candidate.styleJson, JSON.stringify(replacementMetadata)]);
      expect(await repository.replacement()).toEqual({ ...candidate, removalPending: true });
      return { kind: 'reload-required' };
    })).resolves.toEqual({ kind: 'reload-required' });

    db.close();
    db = new DatabaseSync(path);
    repository = new BackgroundMapOperationRepository(adapter(db));
    expect(await publishBackgroundMapReplacement(repository, listPacks, async () => true)).toBe(false);
    expect(await replacementBackgroundMapStore(repository).current()).toBeNull();
    expect(await repository.current()).toEqual({ metadata, packId });

    packs = [packs[0]];
    await expect(removeBoundBackgroundMapPack(
      replacementBackgroundMapStore(repository, true), otherId, listPacks, digestStyle,
      async () => ({ kind: 'missing', packId: otherId }),
    )).resolves.toEqual({ kind: 'removed', packId: otherId });
    expect(await repository.current()).toEqual({ metadata, packId });
    expect(await repository.styleForPack(packId)).toEqual({ metadata, styleJson: active.styleJson });
    expect(await repository.replacement()).toBeNull();
    expect(await repository.stageReplacement(active, replacementMetadata, candidate.styleJson)).toBe(true);
  });

  it('clears only the confirmed unbound replacement and keeps the active map after reopen', async () => {
    const active = { metadata, packId, styleJson: '{"version":8,"name":"old"}' };
    const candidate = { metadata: replacementMetadata, packId: null, styleJson: '{"version":8,"name":"new"}' };
    const { operationId } = replacementMetadata;
    await repository.prepare(metadata, active.styleJson);
    await repository.bindPack(metadata, packId);
    await repository.stageReplacement(active, replacementMetadata, candidate.styleJson);

    for (const reply of [{ kind: 'conflict' }, { kind: 'reload-required' }, { kind: 'absent', operationId: otherId }]) {
      await expect(discardUnboundBackgroundMapReplacement(repository, operationId, async () => reply))
        .resolves.toEqual({ kind: reply.kind === 'reload-required' ? 'reload-required' : 'conflict' });
      expect(await repository.replacement()).toEqual(candidate);
    }
    await expect(discardUnboundBackgroundMapReplacement(repository, otherId, async () => {
      throw new Error('an outdated selection must not reach native');
    })).resolves.toEqual({ kind: 'conflict' });

    await expect(discardUnboundBackgroundMapReplacement(repository, operationId, async (style, raw) => {
      expect([style, raw]).toEqual([candidate.styleJson, JSON.stringify(replacementMetadata)]);
      return { kind: 'absent', operationId };
    })).resolves.toEqual({ kind: 'discarded' });
    db.close();
    db = new DatabaseSync(path);
    repository = new BackgroundMapOperationRepository(adapter(db));
    expect(await repository.replacement()).toBeNull();
    expect(await repository.current()).toEqual({ metadata, packId });
    expect(await repository.styleForPack(packId)).toEqual({ metadata, styleJson: active.styleJson });
  });

  it('preserves the previous binding on publication and clears only that version after SDK confirmation', async () => {
    const previous = { metadata, packId, styleJson: '{"version":8,"name":"old"}' };
    const active = { metadata: replacementMetadata, packId: otherId, styleJson: '{"version":8,"name":"new"}' };
    const activeSdk = { id: otherId, bounds: newerPlan.bounds, metadata: replacementMetadata };
    let packs = [{ id: packId, bounds: plan.bounds, metadata }, activeSdk];
    const listPacks = async () => packs;
    const digestStyle = async () => metadata.localStyleSha256;
    await repository.prepare(metadata, previous.styleJson);
    await repository.bindPack(metadata, packId);
    await repository.stageReplacement(previous, replacementMetadata, active.styleJson);
    await repository.bindReplacementPack(previous, active, otherId);
    expect(await publishBackgroundMapReplacement(repository, listPacks, async () => true)).toBe(true);
    expect(await repository.retired()).toEqual(previous);
    expect(await repository.stageReplacement(active, previous.metadata, previous.styleJson)).toBe(false);
    expect(await repository.reservePackRemoval(active)).toBe(false);

    await expect(removeBoundBackgroundMapPack(
      retiredBackgroundMapStore(repository), otherId, listPacks, digestStyle, async () => {
        throw new Error('a previous-version action must not delete the displayed pack');
      },
    )).resolves.toEqual({ kind: 'conflict' });
    await expect(removeBoundBackgroundMapPack(
      retiredBackgroundMapStore(repository), packId, listPacks, digestStyle, async (id, style, raw) => {
        expect([id, style, raw]).toEqual([packId, previous.styleJson, JSON.stringify(metadata)]);
        expect(await repository.retired()).toEqual({ ...previous, removalPending: true });
        return { kind: 'reload-required' };
      },
    )).resolves.toEqual({ kind: 'reload-required' });

    db.close();
    db = new DatabaseSync(path);
    repository = new BackgroundMapOperationRepository(adapter(db));
    expect(await repository.retired()).toEqual({ ...previous, removalPending: true });
    expect(await repository.reservePackRemoval(active)).toBe(false);
    packs = [activeSdk];
    await expect(removeBoundBackgroundMapPack(retiredBackgroundMapStore(repository), packId, listPacks, digestStyle,
      async () => ({ kind: 'missing', packId }))).resolves.toEqual({ kind: 'removed', packId });
    expect(await repository.retired()).toBeNull();
    expect(await repository.current()).toEqual({ metadata: replacementMetadata, packId: otherId });
    expect(await repository.styleForPack(otherId)).toEqual({ metadata: active.metadata, styleJson: active.styleJson });
    expect(await repository.stageReplacement(active, previous.metadata, previous.styleJson)).toBe(true);
  });

  it('keeps the replacement when SDK creation or recovery wins the race with discard', async () => {
    const active = { metadata, packId, styleJson: '{"version":8,"name":"old"}' };
    const candidate = { metadata: replacementMetadata, styleJson: '{"version":8,"name":"new"}' };
    const { operationId } = replacementMetadata;
    await repository.prepare(metadata, active.styleJson);
    await repository.bindPack(metadata, packId);
    await repository.stageReplacement(active, replacementMetadata, candidate.styleJson);

    const nativeStarted = Promise.withResolvers<void>();
    const nativeReturn = Promise.withResolvers<{ kind: string }>();
    const prepare = prepareInactiveReplacementPack(repository, async () => [], () => {
      nativeStarted.resolve();
      return nativeReturn.promise;
    });
    await nativeStarted.promise;
    const absent = { kind: 'absent', operationId };
    await expect(discardUnboundBackgroundMapReplacement(repository, operationId, async () => absent))
      .resolves.toEqual({ kind: 'busy' });
    nativeReturn.resolve({ kind: 'unavailable' });
    await expect(prepare).resolves.toEqual({ kind: 'unavailable' });

    const otherConnection = new DatabaseSync(path);
    try {
      const recovery = new BackgroundMapOperationRepository(adapter(otherConnection));
      await expect(discardUnboundBackgroundMapReplacement(repository, operationId, async () => {
        await expect(prepareInactiveReplacementPack(repository, async () => [], async () => {
          throw new Error('discard must block new native preparation');
        })).resolves.toEqual({ kind: 'busy' });
        expect(await recovery.bindReplacementPack(active, candidate, otherId)).toBe(true);
        return absent;
      })).resolves.toEqual({ kind: 'conflict' });
      expect(await repository.replacement()).toEqual({ ...candidate, packId: otherId });
      expect(await repository.styleForPack(packId)).toEqual({ metadata, styleJson: active.styleJson });
    } finally {
      otherConnection.close();
    }
  });

  it('validates the exact unbound record after reopen and skips missing, foreign and bound rows', async () => {
    const styleJson = '{"name":"여행"}';
    const requestScope: BackgroundMapRequestScope = {
      schemaVersion: 1,
      origin: 'https://tiles.openfreemap.org',
      operationId: metadata.operationId,
      localStyleSha256: metadata.localStyleSha256,
      tileJsonSha256: metadata.tileJsonSha256,
      plan,
      resources: { vector: '', raster: '', glyphs: '', fontStacks: [], sprite: '' },
      limits: { maxTileAttempts: 2_500, maxBodyBytes: 50_000_000, maxConcurrentRequests: 4 },
    };
    const prepared = { metadata, requestScope };
    const seen: string[][] = [];
    const validate = async (...args: [string, string, string]) => {
      seen.push(args);
      return true;
    };
    const localURL = `https://offline-style.trip-painting.invalid/v1/${metadata.operationId}/${metadata.localStyleSha256}.json`;
    const registerStyle = async (...args: [string, string, string]) => {
      seen.push(args);
      return localURL;
    };

    expect(await validatePreparedBackgroundMapDownload(repository, prepared, validate)).toBe(false);
    expect(await registerPreparedBackgroundMapStyle(repository, prepared, registerStyle)).toBeNull();
    expect(await repository.prepare(metadata, styleJson)).toBe(true);
    db.close();
    db = new DatabaseSync(path);
    repository = new BackgroundMapOperationRepository(adapter(db));
    expect(await validatePreparedBackgroundMapDownload(repository, prepared, validate)).toBe(true);
    expect(await validatePreparedBackgroundMapDownload(repository, prepared, async () => false)).toBe(false);
    expect(await registerPreparedBackgroundMapStyle(repository, prepared, registerStyle)).toBe(localURL);
    expect(await registerPreparedBackgroundMapStyle(repository, prepared, async () => `${localURL}?other`)).toBeNull();
    const foreign = { ...prepared, metadata: { ...metadata, operationId: otherId } };
    expect(await validatePreparedBackgroundMapDownload(repository, foreign, validate)).toBe(false);
    expect(await repository.bindPack(metadata, packId)).toBe(true);
    expect(await validatePreparedBackgroundMapDownload(repository, prepared, validate)).toBe(false);
    expect(await registerPreparedBackgroundMapStyle(repository, prepared, registerStyle)).toBeNull();
    const input = [JSON.stringify(requestScope), styleJson, JSON.stringify(metadata)];
    expect(seen).toEqual([input, input]);
  });

  it('skips a legacy row without style and non-text style bytes', async () => {
    expect(await repository.prepare(metadata)).toBe(true);
    expect(await repository.preparedDownloadRecord(metadata)).toBeNull();
    db.prepare('UPDATE background_map_operation SET style_json=?').run(Buffer.from('{}'));
    expect(await repository.preparedDownloadRecord(metadata)).toBeNull();
  });

  it('preserves an unbound operation across reopen, then saves the matching SDK ID', async () => {
    expect(await repository.current()).toBeNull();
    expect(await repository.prepare(metadata)).toBe(true);
    db.close();
    db = new DatabaseSync(path);
    repository = new BackgroundMapOperationRepository(adapter(db));
    await repository.initialize();
    expect(await repository.current()).toEqual({ metadata, packId: null });
    expect(await repository.bindPack(metadata, packId)).toBe(true);
    db.close();
    db = new DatabaseSync(path);
    expect(await new BackgroundMapOperationRepository(adapter(db)).current()).toEqual({
      metadata,
      packId,
    });
  });

  it('preserves a single operation when two connections prepare at the same time', async () => {
    const other = new DatabaseSync(path);
    const contender = { ...metadata, operationId: otherId };
    try {
      const results = await Promise.all([
        repository.prepare(metadata),
        new BackgroundMapOperationRepository(adapter(other)).prepare(contender),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await repository.current()).toEqual({
        metadata: results[0] ? metadata : contender,
        packId: null,
      });
    } finally {
      other.close();
    }
  });

  it('rejects a different style, operation or second SDK ID while same-ID retry succeeds', async () => {
    await repository.prepare(metadata);
    expect(
      await repository.bindPack({ ...metadata, localStyleSha256: 'd'.repeat(64) }, packId),
    ).toBe(false);
    expect(await repository.bindPack({ ...metadata, operationId: otherId }, packId)).toBe(false);
    expect(await repository.bindPack(metadata, packId)).toBe(true);
    expect(await repository.bindPack(metadata, otherId)).toBe(false);
    expect(await repository.bindPack(metadata, packId)).toBe(true);
  });

  it('reports and preserves malformed stored metadata', async () => {
    db.exec("INSERT INTO background_map_operation(slot,metadata) VALUES (1,'{}')");
    await expect(repository.current()).rejects.toThrow();
    expect(await repository.prepare(metadata)).toBe(false);
    expect(db.prepare('SELECT metadata FROM background_map_operation').get()?.metadata).toBe('{}');
  });

  it('recovers and binds an existing SDK pack without creating a second pack', async () => {
    let reads = 0;
    const list = async () => {
      reads++;
      return [{ id: packId, bounds: plan.bounds, metadata }];
    };
    expect(await recoverBackgroundMapOperation(repository, list)).toEqual({ kind: 'idle' });
    expect(reads).toBe(0);
    await repository.prepare(metadata);
    expect(await recoverBackgroundMapOperation(repository, list)).toEqual({
      kind: 'found',
      packId,
    });
    expect(reads).toBe(1);
    expect((await repository.current())?.packId).toBe(packId);
  });

  it('distinguishes work awaiting creation, a missing bound pack, and conflicting identities', async () => {
    await repository.prepare(metadata);
    expect(await recoverBackgroundMapOperation(repository, async () => [])).toEqual({
      kind: 'awaiting-pack',
    });
    await repository.bindPack(metadata, packId);
    expect(await recoverBackgroundMapOperation(repository, async () => [])).toEqual({
      kind: 'missing-pack',
      packId,
    });
    expect(
      await recoverBackgroundMapOperation(repository, async () => [
        { id: otherId, bounds: plan.bounds, metadata },
      ]),
    ).toEqual({ kind: 'conflict' });
    expect((await repository.current())?.packId).toBe(packId);
  });

  it('reports a competing SDK ID binding without replacing it', async () => {
    await repository.prepare(metadata);
    const result = await recoverBackgroundMapOperation(repository, async () => {
      await repository.bindPack(metadata, otherId);
      return [{ id: packId, bounds: plan.bounds, metadata }];
    });
    expect(result).toEqual({ kind: 'conflict' });
    expect((await repository.current())?.packId).toBe(otherId);
  });
});
