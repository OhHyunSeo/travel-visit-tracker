import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { regionPack, regions } from '../src/data/regions';
import { readBackgroundMapCatalog, selectBackgroundMapCatalogRange } from '../src/domain/backgroundMapCatalog';
import {
  decideBackgroundMapStart,
  prepareBackgroundMapOperation,
  prepareInactiveBackgroundMapPack,
  recoverBackgroundMapStyle,
  recoverPreparedBackgroundMapDownload,
  registerPreparedBackgroundMapStyle,
  removeBoundBackgroundMapPack,
  startBoundBackgroundMapPack,
} from '../src/services/backgroundMapOperation';
import {
  matchBackgroundMapSymbolRequest,
  matchBackgroundMapTileRequest,
  planBackgroundMapFromMetadata,
} from '../src/domain/backgroundMapMetadata';

const origin = 'https://tiles.openfreemap.org';
const tileVersion = '20261025_080012_pt';
const vector = `${origin}/planet/${tileVersion}/{z}/{x}/{y}.pbf`;
const raster = `${origin}/natural_earth/ne2sr/{z}/{x}/{y}.png`;
const glyphs = `${origin}/fonts/{fontstack}/{range}.pbf`;
const sprite = `${origin}/sprites/ofm_f384/ofm`;
const regionId = regions.find((region) => region.sourceName === 'Gangnam-gu')!.id;
const style = {
  version: 8,
  sources: {
    openmaptiles: { type: 'vector', url: `${origin}/planet` },
    ne2_shaded: { type: 'raster', maxzoom: 6, tileSize: 256, tiles: [raster] },
  },
  glyphs,
  sprite,
  layers: [
    { id: 'background', type: 'background' },
    { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water' },
    {
      id: 'places',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'place',
      layout: { 'text-font': ['Noto Sans Regular'] },
    },
  ],
};
const tileJson = {
  tilejson: '3.0.0',
  tiles: [vector],
  minzoom: 0,
  maxzoom: 14,
  bounds: [-180, -85.05113, 180, 85.05113],
  attribution: 'OpenFreeMap · OpenStreetMap',
};

const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const digest = async (bytes: Uint8Array) => sha256(bytes);

function fixture(styleBytes: Uint8Array = encode(style), tileBytes: Uint8Array = encode(tileJson)) {
  return {
    bytes: { style: styleBytes, tileJson: tileBytes },
    reference: { styleSha256: sha256(styleBytes), tileJsonSha256: sha256(tileBytes), tileVersion },
  };
}

describe('selecting from a bundled reviewed map release', () => {
  const offer = { regionId, minZoom: 8, maxZoom: 11 };
  const operationId = '9729af8d-20ac-42db-ae59-3773944d5530';
  const rawStyle = JSON.stringify(style, null, 2);
  const rawTileJson = JSON.stringify(tileJson, null, 2);
  const release = {
    schemaVersion: 1,
    boundaryPackId: regionPack.id,
    boundaryPackVersion: regionPack.version,
    rawStyle,
    rawTileJson,
    reference: fixture(Buffer.from(rawStyle), Buffer.from(rawTileJson)).reference,
    regions: [offer],
  };

  it('uses only the reviewed region and zoom interval and sends the exact bundled bytes to preparation', async () => {
    const catalog = readBackgroundMapCatalog(release);
    expect(catalog?.regions).toEqual([{ ...offer, name: '강남구' }]);
    expect(selectBackgroundMapCatalogRange(catalog, { ...offer, maxZoom: 12 })).toBeNull();
    expect(selectBackgroundMapCatalogRange(catalog, { ...offer, regionId: 'unknown' })).toBeNull();
    expect(selectBackgroundMapCatalogRange(catalog, { ...offer, minZoom: 10, maxZoom: 9 })).toBeNull();

    const input = selectBackgroundMapCatalogRange(catalog, { ...offer, maxZoom: 9 });
    expect(input).not.toBeNull();
    if (!input) throw new Error('Expected catalog choice');
    expect(Buffer.from(input.bytes.style).toString()).toBe(release.rawStyle);
    const prepare = vi.fn().mockResolvedValue(true);
    const saved = await prepareBackgroundMapOperation({ prepare }, { ...input, operationId }, digest);
    expect(saved.kind).toBe('prepared');
    if (saved.kind !== 'prepared') throw new Error('Expected prepared catalog choice');
    expect(saved.requestScope.plan).toMatchObject({ regionId, minZoom: 8, maxZoom: 9 });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(saved.metadata, saved.styleJson);
  });

  it('keeps the catalog unavailable for stale boundaries, invalid regions or invalid limits', () => {
    for (const invalid of [
      null,
      { ...release, boundaryPackVersion: 'old' },
      { ...release, regions: [offer, offer] },
      { ...release, regions: [{ ...offer, regionId: 'unknown' }] },
      { ...release, regions: [{ ...offer, minZoom: 7 }] },
      { ...release, rawStyle: ' '.repeat(65_537) },
    ]) expect(readBackgroundMapCatalog(invalid)).toBeNull();
  });

  it('rejects a changed packaged document before writing the preparation record', async () => {
    const catalog = readBackgroundMapCatalog({ ...release, rawTileJson: release.rawTileJson + '\n' });
    const input = selectBackgroundMapCatalogRange(catalog, offer);
    if (!input) throw new Error('Expected catalog choice for verification');
    const prepare = vi.fn();
    await expect(prepareBackgroundMapOperation({ prepare }, { ...input, operationId }, digest))
      .rejects.toMatchObject({ reason: 'digest' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('builds a reproducible catalog from reviewed files and writes nothing for changed bytes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'tp-reviewed-map-'));
    try {
      const review = join(directory, 'review.json');
      const styleFile = join(directory, 'style.json');
      const tileFile = join(directory, 'tiles.json');
      const { rawStyle, rawTileJson, ...reviewed } = release;
      writeFileSync(review, JSON.stringify({ ...reviewed, unrelated: 'leave this out' }));
      writeFileSync(styleFile, rawStyle);
      writeFileSync(tileFile, rawTileJson);
      const script = fileURLToPath(new URL('../../scripts/build-reviewed-map-catalog.mts', import.meta.url));
      const run = () => spawnSync(process.execPath, ['--import', 'tsx', script, review, styleFile, tileFile], { encoding: 'utf8' });

      const first = run();
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      expect(JSON.parse(first.stdout)).toEqual(release);
      expect(run().stdout).toBe(first.stdout);

      writeFileSync(tileFile, rawTileJson + '\n');
      const changed = run();
      expect(changed.status).toBe(1);
      expect(changed.stdout).toBe('');
      expect(changed.stderr).toContain('metadata: digest');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('preparing a background map operation', () => {
  const operationId = '9729af8d-20ac-42db-ae59-3773944d5530';

  it('stores the hash of the generated UTF-8 style and the exact reviewed plan', async () => {
    const { bytes, reference } = fixture();
    const prepare = vi.fn().mockResolvedValue(true);
    const result = await prepareBackgroundMapOperation(
      { prepare },
      { operationId, regionId, bytes, reference, minZoom: 10, maxZoom: 11 },
      digest,
    );
    expect(result.kind).toBe('prepared');
    if (result.kind !== 'prepared') throw new Error('Expected prepared style');
    expect(prepare).toHaveBeenCalledExactlyOnceWith(result.metadata, result.styleJson);
    expect(result.metadata).toMatchObject({
      operationId,
      tileJsonSha256: reference.tileJsonSha256,
      localStyleSha256: sha256(Buffer.from(result.styleJson)),
    });
    expect(result.metadata.localStyleSha256).not.toBe(reference.styleSha256);
    expect(JSON.parse(result.metadata.plan)).toMatchObject({ regionId, minZoom: 10, maxZoom: 11 });
    expect(result.requestScope).toEqual({
      schemaVersion: 1,
      origin,
      operationId,
      localStyleSha256: result.metadata.localStyleSha256,
      tileJsonSha256: reference.tileJsonSha256,
      plan: JSON.parse(result.metadata.plan),
      resources: { vector, raster, glyphs, sprite, fontStacks: ['Noto Sans Regular'] },
      limits: { maxTileAttempts: 2500, maxBodyBytes: 50_000_000, maxConcurrentRequests: 4 },
    });
    expect(Object.isFrozen(result.requestScope)).toBe(true);
    expect(Object.isFrozen(result.requestScope.limits)).toBe(true);
    expect(Object.isFrozen(result.requestScope.plan.tileRanges)).toBe(true);
  });

  it('hands off only the exact resources covered by the selected plan', async () => {
    const result = await prepareBackgroundMapOperation(
      { prepare: vi.fn().mockResolvedValue(true) },
      { operationId, regionId, ...fixture(), minZoom: 10, maxZoom: 10 },
      digest,
    );
    if (result.kind !== 'prepared') throw new Error('Expected prepared operation');
    const scope = result.requestScope;
    const range = scope.plan.tileRanges.find((item) => item.source === 'vector')!;
    const selected = tileUrl(vector, 10, range.minX, range.minY);
    expect(matchBackgroundMapTileRequest(scope, selected)).toEqual({
      source: 'vector',
      zoom: 10,
      x: range.minX,
      y: range.minY,
    });
    expect(
      matchBackgroundMapTileRequest(scope, tileUrl(vector, 11, range.minX, range.minY)),
    ).toBeUndefined();
    expect(
      matchBackgroundMapTileRequest(scope, tileUrl(vector, 10, range.maxX + 1, range.minY)),
    ).toBeUndefined();
    expect(matchBackgroundMapTileRequest(scope, `${selected}?extra=1`)).toBeUndefined();
    expect(
      matchBackgroundMapSymbolRequest(scope, `${origin}/fonts/Noto%20Sans%20Regular/0-255.pbf`),
    ).toMatchObject({ kind: 'glyph' });
    expect(
      matchBackgroundMapSymbolRequest(scope, `${origin}/fonts/Noto%20Sans%20Bold/0-255.pbf`),
    ).toBeUndefined();
    expect(matchBackgroundMapSymbolRequest(scope, `${sprite}@2x.png`)).toMatchObject({
      kind: 'sprite',
      scale: 2,
    });
    expect(matchBackgroundMapSymbolRequest(scope, `${sprite}/other.png`)).toBeUndefined();
  });

  it('keeps an existing operation and withholds the next style', async () => {
    const prepare = vi.fn().mockResolvedValue(false);
    expect(
      await prepareBackgroundMapOperation(
        { prepare },
        { operationId, regionId, ...fixture() },
        digest,
      ),
    ).toEqual({ kind: 'busy' });
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('keeps the initial operation ID when the caller changes its input during verification', async () => {
    const prepare = vi.fn().mockResolvedValue(true);
    const input = { operationId, regionId, ...fixture() };
    const pending = prepareBackgroundMapOperation({ prepare }, input, digest);
    input.operationId = '9729af8d-20ac-42db-ae59-3773944d5531';
    const result = await pending;

    expect(result).toMatchObject({
      kind: 'prepared',
      metadata: { operationId },
      requestScope: { operationId },
    });
    expect(prepare.mock.calls[0]?.[0].operationId).toBe(operationId);
  });

  it('does not write an operation if reviewed metadata fails verification', async () => {
    const { bytes, reference } = fixture();
    const prepare = vi.fn();
    bytes.style[0] = 0;
    await expect(
      prepareBackgroundMapOperation(
        { prepare },
        { operationId, regionId, bytes, reference },
        digest,
      ),
    ).rejects.toMatchObject({ reason: 'digest' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('regenerates the exact style from a saved operation after reading it again', async () => {
    const { bytes, reference } = fixture();
    const prepared = await prepareBackgroundMapOperation(
      { prepare: vi.fn().mockResolvedValue(true) },
      { operationId, regionId, bytes, reference, minZoom: 10, maxZoom: 10 },
      digest,
    );
    if (prepared.kind !== 'prepared') throw new Error('Expected prepared style');
    const restored = JSON.parse(JSON.stringify(prepared.metadata));
    await expect(recoverBackgroundMapStyle(restored, bytes, digest)).resolves.toBe(
      prepared.styleJson,
    );
    await expect(
      recoverBackgroundMapStyle({ ...restored, localStyleSha256: '0'.repeat(64) }, bytes, digest),
    ).rejects.toThrow('Saved background map style hash differs');
    const changedConfig = encode({ ...tileJson, attribution: 'changed' });
    await expect(
      recoverBackgroundMapStyle(restored, { ...bytes, tileJson: changedConfig }, digest),
    ).rejects.toMatchObject({ reason: 'digest' });
  });

  it('recovers the same scope and style address after loading a saved preparation', async () => {
    const source = fixture();
    const prepared = await prepareBackgroundMapOperation(
      { prepare: vi.fn().mockResolvedValue(true) },
      { operationId, regionId, ...source, minZoom: 9, maxZoom: 10 },
      digest,
    );
    if (prepared.kind !== 'prepared') throw new Error('Expected prepared operation');
    const record = { metadata: JSON.stringify(prepared.metadata), styleJson: prepared.styleJson };
    const store = {
      current: async () => ({ metadata: JSON.parse(record.metadata), packId: null }),
      preparedDownloadRecord: vi.fn().mockResolvedValue(record),
    };
    const recovered = await recoverPreparedBackgroundMapDownload(store, source.bytes, digest);
    expect(recovered).toEqual({ metadata: prepared.metadata, requestScope: prepared.requestScope });
    if (!recovered) throw new Error('Expected recovered preparation');
    const address = `https://offline-style.trip-painting.invalid/v1/${operationId}/${prepared.metadata.localStyleSha256}.json`;
    const register = vi.fn().mockResolvedValue(address);
    expect(await registerPreparedBackgroundMapStyle(store, recovered, register)).toBe(address);
    expect(register).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(prepared.requestScope), record.styleJson, record.metadata,
    );
    store.preparedDownloadRecord.mockResolvedValue({ ...record, styleJson: `${record.styleJson} ` });
    await expect(recoverPreparedBackgroundMapDownload(store, source.bytes, digest)).rejects.toThrow(
      'Saved background map style bytes differ',
    );
    await expect(recoverPreparedBackgroundMapDownload(store, fixture(encode({ ...style, extra: true })).bytes, digest))
      .rejects.toMatchObject({ reason: 'digest' });
  });

  it('defers to an existing pack if it was attached during the preparation recheck', async () => {
    const source = fixture();
    const prepared = await prepareBackgroundMapOperation(
      { prepare: vi.fn().mockResolvedValue(true) },
      { operationId, regionId, ...source },
      digest,
    );
    if (prepared.kind !== 'prepared') throw new Error('Expected prepared operation');
    const packId = '1b433638-83b7-4d7b-ae95-63c41f70abcd';
    let attachedPack: string | null = null;
    const store = {
      current: async () => ({ metadata: prepared.metadata, packId: attachedPack }),
      preparedDownloadRecord: vi.fn().mockImplementation(async () => attachedPack ? null : {
        metadata: JSON.stringify(prepared.metadata), styleJson: prepared.styleJson,
      }),
    };
    const attachWhileHashing = async (data: Uint8Array) => {
      attachedPack = packId;
      return digest(data);
    };
    expect(await recoverPreparedBackgroundMapDownload(store, source.bytes, attachWhileHashing)).toBeNull();
    expect(store.preparedDownloadRecord).toHaveBeenCalledTimes(1);
    expect(await recoverPreparedBackgroundMapDownload(store, source.bytes, digest)).toBeNull();
    expect(store.preparedDownloadRecord).toHaveBeenCalledTimes(1);
  });
});

describe('checking whether a prepared background map can start', () => {
  const operationId = '9729af8d-20ac-42db-ae59-3773944d5530';
  const packId = '1b433638-83b7-4d7b-ae95-63c41f70abcd';

  async function preparedFixture() {
    const source = fixture();
    const prepared = await prepareBackgroundMapOperation(
      { prepare: vi.fn().mockResolvedValue(true) },
      { operationId, regionId, ...source, minZoom: 9, maxZoom: 10 },
      digest,
    );
    if (prepared.kind !== 'prepared') throw new Error('Expected prepared operation');
    const record = { metadata: JSON.stringify(prepared.metadata), styleJson: prepared.styleJson };
    const store = {
      current: vi.fn().mockResolvedValue({ metadata: prepared.metadata, packId: null }),
      preparedDownloadRecord: vi.fn().mockResolvedValue(record),
      bindPack: vi.fn().mockResolvedValue(true),
    };
    const pack = { id: packId, bounds: prepared.requestScope.plan.bounds, metadata: prepared.metadata };
    return { bytes: source.bytes, prepared, record, store, pack };
  }

  it('returns the exact read-only handoff from the still-unbound row and a fresh pack listing', async () => {
    const { bytes, prepared, record, store } = await preparedFixture();
    const list = vi.fn().mockResolvedValue([]);
    await expect(decideBackgroundMapStart(store, bytes, digest, list)).resolves.toEqual({
      kind: 'eligible',
      requestScope: prepared.requestScope,
      scopeJSON: JSON.stringify(prepared.requestScope),
      styleJSON: record.styleJson,
      metadataJSON: record.metadata,
      styleAddress: `https://offline-style.trip-painting.invalid/v1/${operationId}/${prepared.metadata.localStyleSha256}.json`,
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(store.preparedDownloadRecord.mock.calls).toEqual([[prepared.metadata], [prepared.metadata]]);
  });

  it('reports prior and conflicting packs without hashing or binding a replacement', async () => {
    const { bytes, prepared, store, pack } = await preparedFixture();
    const hashing = vi.fn(digest);
    const list = vi.fn().mockResolvedValue([pack]);
    await expect(decideBackgroundMapStart(store, bytes, hashing, list)).resolves.toEqual({ kind: 'found', packId });

    list.mockResolvedValue([pack, { ...pack, id: operationId }]);
    await expect(decideBackgroundMapStart(store, bytes, hashing, list)).resolves.toEqual({ kind: 'conflict' });

    store.current.mockResolvedValue({ metadata: prepared.metadata, packId });
    list.mockResolvedValue([]);
    await expect(decideBackgroundMapStart(store, bytes, hashing, list)).resolves.toEqual({ kind: 'missing-pack', packId });
    expect(hashing).not.toHaveBeenCalled();
    expect(store.preparedDownloadRecord).not.toHaveBeenCalled();
  });

  it('detects an SDK pack that appears while loading the unbound preparation', async () => {
    const { bytes, store, pack } = await preparedFixture();
    const list = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([pack]);
    await expect(decideBackgroundMapStart(store, bytes, digest, list)).resolves.toEqual({ kind: 'found', packId });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('withholds an eligible decision when the durable row changes before or during the final listing', async () => {
    const { bytes, prepared, record, store } = await preparedFixture();
    const list = vi.fn().mockResolvedValue([]);
    store.preparedDownloadRecord.mockResolvedValueOnce(null);
    store.current.mockResolvedValueOnce({ metadata: prepared.metadata, packId: null })
      .mockResolvedValueOnce({ metadata: prepared.metadata, packId });
    await expect(decideBackgroundMapStart(store, bytes, digest, list)).resolves.toEqual({ kind: 'changed' });
    expect(list).toHaveBeenCalledTimes(1);

    store.preparedDownloadRecord.mockResolvedValueOnce(record).mockResolvedValueOnce({
      ...record, styleJson: `${record.styleJson} `,
    });
    await expect(decideBackgroundMapStart(store, bytes, digest, list)).resolves.toEqual({ kind: 'changed' });
  });

  describe('preparing an inactive native pack', () => {
    it('passes the exact saved bytes to native and binds only after a fresh matching listing', async () => {
      const { prepared, record, store, pack } = await preparedFixture();
      let packs: readonly (typeof pack)[] = [];
      const list = vi.fn(async () => packs);
      const native = vi.fn(async () => {
        packs = [pack];
        return { kind: 'prepared', packId };
      });

      await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind: 'prepared', packId });
      expect(native).toHaveBeenCalledExactlyOnceWith(record.styleJson, record.metadata);
      expect(store.bindPack).toHaveBeenCalledExactlyOnceWith(prepared.metadata, packId);
      const [nativeCall] = native.mock.invocationCallOrder;
      const [bindCall] = store.bindPack.mock.invocationCallOrder;
      expect(list.mock.invocationCallOrder[0]).toBeLessThan(nativeCall);
      expect(list.mock.invocationCallOrder.at(-1)).toBeGreaterThan(nativeCall);
      expect(list.mock.invocationCallOrder.at(-1)).toBeLessThan(bindCall);
    });

    it('recovers an exact previously created pack without asking native to create again', async () => {
      const { prepared, store, pack } = await preparedFixture();
      const list = vi.fn().mockResolvedValue([pack]);
      const native = vi.fn();

      await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind: 'found', packId });
      expect(store.bindPack).toHaveBeenCalledExactlyOnceWith(prepared.metadata, packId);
      expect(native).not.toHaveBeenCalled();
    });

    it('does not create a pack when there is no preparation or a recorded pack disappeared', async () => {
      const { prepared, store } = await preparedFixture();
      const list = vi.fn().mockResolvedValue([]);
      const native = vi.fn();
      store.current.mockResolvedValueOnce(null);

      await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind: 'idle' });
      expect(list).not.toHaveBeenCalled();

      store.current.mockResolvedValue({ metadata: prepared.metadata, packId });
      await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind: 'missing-pack', packId });
      expect(native).not.toHaveBeenCalled();
      expect(store.bindPack).not.toHaveBeenCalled();
    });

    it.each(['busy', 'unavailable', 'conflict'] as const)(
      'keeps native %s without binding any pack',
      async (kind) => {
        const { store } = await preparedFixture();
        const list = vi.fn().mockResolvedValue([]);
        const native = vi.fn().mockResolvedValue({ kind });

        await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind });
        expect(store.bindPack).not.toHaveBeenCalled();
      },
    );

    it.each(['invalid token', 'missing pack', 'different pack id', 'duplicate pack'] as const)(
      'rejects %s after the native handoff without writing a pack id',
      async (scenario) => {
        const { store, pack } = await preparedFixture();
        let packs: readonly (typeof pack)[] = [];
        const list = vi.fn(async () => packs);
        const native = vi.fn(async () => {
          if (scenario === 'invalid token') return { kind: 'prepared', packId: 'invalid-id' };
          if (scenario === 'different pack id') packs = [{ ...pack, id: operationId }];
          if (scenario === 'duplicate pack') packs = [pack, { ...pack, id: operationId }];
          return { kind: 'prepared', packId };
        });

        await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind: 'conflict' });
        expect(native).toHaveBeenCalledTimes(1);
        expect(store.bindPack).not.toHaveBeenCalled();
      },
    );

    it('does not bind a successful native result if the saved row changes during the handoff', async () => {
      const { record, store, pack } = await preparedFixture();
      let packs: readonly (typeof pack)[] = [];
      const list = vi.fn(async () => packs);
      const native = vi.fn(async () => {
        store.preparedDownloadRecord.mockResolvedValue({ ...record, styleJson: `${record.styleJson} ` });
        packs = [pack];
        return { kind: 'prepared', packId };
      });

      await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind: 'conflict' });
      expect(store.bindPack).not.toHaveBeenCalled();
    });

    it('allows one native handoff for concurrent calls using the same repository', async () => {
      const { store, pack } = await preparedFixture();
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let packs: readonly (typeof pack)[] = [];
      const list = vi.fn(async () => packs);
      const native = vi.fn(async () => {
        entered.resolve();
        await finish.promise;
        packs = [pack];
        return { kind: 'prepared', packId };
      });

      const pending = prepareInactiveBackgroundMapPack(store, list, native);
      await entered.promise;
      try {
        await expect(prepareInactiveBackgroundMapPack(store, list, native)).resolves.toEqual({ kind: 'busy' });
      } finally {
        finish.resolve();
      }
      await expect(pending).resolves.toEqual({ kind: 'prepared', packId });
      expect(native).toHaveBeenCalledTimes(1);
      expect(store.bindPack).toHaveBeenCalledTimes(1);
    });
  });

  describe('explicitly starting a bound pack', () => {
    async function boundFixture() {
      const { prepared, pack } = await preparedFixture();
      const operation = { metadata: prepared.metadata, packId };
      const saved = { metadata: prepared.metadata, styleJson: prepared.styleJson };
      const store = {
        current: vi.fn().mockResolvedValue(operation),
        styleForPack: vi.fn().mockResolvedValue(saved),
        reservePackRemoval: vi.fn().mockResolvedValue(true),
        clearRemovedPack: vi.fn().mockResolvedValue(true),
      };
      const listPacks = vi.fn().mockResolvedValue([pack]);
      const digestStyle = vi.fn(async (value: string) => sha256(Buffer.from(value)));
      const startNative = vi.fn().mockResolvedValue({ kind: 'started', packId });
      return { store, pack, operation, saved, listPacks, digestStyle, startNative };
    }

    it('submits exactly the bound ID and digest-verified original style and metadata', async () => {
      const { store, operation, saved, listPacks, digestStyle, startNative } = await boundFixture();
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'started', packId,
      });
      expect(digestStyle).toHaveBeenCalledExactlyOnceWith(saved.styleJson);
      expect(startNative).toHaveBeenCalledExactlyOnceWith(packId, saved.styleJson, JSON.stringify(operation.metadata));
      const [nativeCall] = startNative.mock.invocationCallOrder;
      expect(listPacks.mock.invocationCallOrder.at(-1)).toBeLessThan(nativeCall);
      expect(store.styleForPack.mock.invocationCallOrder.at(-1)).toBeLessThan(nativeCall);
    });

    it('clears storage only after native confirms the selected pack is gone', async () => {
      const { store, operation, saved, listPacks, digestStyle } = await boundFixture();
      const removeNative = vi.fn().mockResolvedValue({ kind: 'removed', packId });
      await expect(removeBoundBackgroundMapPack(store, packId, listPacks, digestStyle, removeNative))
        .resolves.toEqual({ kind: 'removed', packId });
      expect(removeNative).toHaveBeenCalledExactlyOnceWith(packId, saved.styleJson, JSON.stringify(operation.metadata));
      expect(store.clearRemovedPack).toHaveBeenCalledExactlyOnceWith(operation.metadata, packId, saved.styleJson);
    });

    it('can finish removing the binding after an earlier native removal', async () => {
      const { store, listPacks, digestStyle } = await boundFixture();
      listPacks.mockResolvedValue([]);
      const removeNative = vi.fn().mockResolvedValue({ kind: 'missing', packId });
      store.clearRemovedPack.mockRejectedValueOnce(new Error('write interrupted'));
      await expect(removeBoundBackgroundMapPack(store, packId, listPacks, digestStyle, removeNative))
        .rejects.toThrow('write interrupted');
      await expect(removeBoundBackgroundMapPack(store, packId, listPacks, digestStyle, removeNative))
        .resolves.toEqual({ kind: 'removed', packId });
    });

    it('preserves the binding when selection or native acknowledgement is wrong', async () => {
      const { store, listPacks, digestStyle } = await boundFixture();
      const removeNative = vi.fn().mockResolvedValue({ kind: 'removed', packId: operationId });
      await expect(removeBoundBackgroundMapPack(store, operationId, listPacks, digestStyle, removeNative))
        .resolves.toEqual({ kind: 'conflict' });
      expect(removeNative).not.toHaveBeenCalled();
      await expect(removeBoundBackgroundMapPack(store, packId, listPacks, digestStyle, removeNative))
        .resolves.toEqual({ kind: 'conflict' });
      expect(store.clearRemovedPack).not.toHaveBeenCalled();
    });

    it('preserves the binding when an SDK removal needs a fresh storage list', async () => {
      const { store, listPacks, digestStyle } = await boundFixture();
      listPacks.mockResolvedValue([]);
      const removeNative = vi.fn().mockResolvedValue({ kind: 'reload-required' });
      await expect(removeBoundBackgroundMapPack(store, packId, listPacks, digestStyle, removeNative))
        .resolves.toEqual({ kind: 'reload-required' });
      expect(store.clearRemovedPack).not.toHaveBeenCalled();
    });

    it('does not inspect SDK packs for an empty or unbound operation', async () => {
      const { store, operation, listPacks, digestStyle, startNative } = await boundFixture();
      store.current.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...operation, packId: null });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
          kind: 'unavailable',
        });
      }
      expect(listPacks).not.toHaveBeenCalled();
      expect(digestStyle).not.toHaveBeenCalled();
      expect(startNative).not.toHaveBeenCalled();
    });

    it('rejects a missing, foreign or duplicate SDK pack before calling native', async () => {
      const { store, pack, listPacks, digestStyle, startNative } = await boundFixture();
      listPacks.mockResolvedValue([]);
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'missing-pack', packId,
      });

      const foreign = { ...pack, metadata: { ...pack.metadata, operationId: packId } };
      listPacks.mockResolvedValue([foreign]);
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'conflict',
      });

      listPacks.mockResolvedValue([pack, { ...pack, id: operationId }]);
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'conflict',
      });
      expect(startNative).not.toHaveBeenCalled();
    });

    it('rejects changed bytes even when the style decodes to the same object', async () => {
      const { store, saved, listPacks, digestStyle, startNative } = await boundFixture();
      const changed = ` ${saved.styleJson}`;
      store.styleForPack.mockResolvedValue({ ...saved, styleJson: changed });

      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'conflict',
      });
      expect(digestStyle).toHaveBeenCalledExactlyOnceWith(changed);
      expect(startNative).not.toHaveBeenCalled();
    });

    it('does not start when a bound pack has no saved style', async () => {
      const { store, listPacks, digestStyle, startNative } = await boundFixture();
      store.styleForPack.mockResolvedValue(null);
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'unavailable',
      });
      expect(digestStyle).not.toHaveBeenCalled();
      expect(startNative).not.toHaveBeenCalled();
    });

    it.each(['bound id', 'saved bytes'] as const)(
      'rechecks the %s after awaiting the digest',
      async (changed) => {
        const { store, operation, saved, listPacks, digestStyle, startNative } = await boundFixture();
        digestStyle.mockImplementationOnce(async (value) => {
          if (changed === 'bound id') store.current.mockResolvedValue({ ...operation, packId: operationId });
          else store.styleForPack.mockResolvedValue({ ...saved, styleJson: `${saved.styleJson} ` });
          return sha256(Buffer.from(value));
        });

        await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
          kind: 'conflict',
        });
        expect(startNative).not.toHaveBeenCalled();
      },
    );

    it('does not start a pack that disappears during digest verification', async () => {
      const { store, listPacks, digestStyle, startNative } = await boundFixture();
      digestStyle.mockImplementationOnce(async (value) => {
        listPacks.mockResolvedValue([]);
        return sha256(Buffer.from(value));
      });
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'missing-pack', packId,
      });
      expect(startNative).not.toHaveBeenCalled();
    });

    it.each(['busy', 'unavailable', 'conflict'] as const)('preserves native %s without reporting success', async (kind) => {
      const { store, listPacks, digestStyle, startNative } = await boundFixture();
      startNative.mockResolvedValue({ kind });
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({ kind });
    });

    it('reports insufficient storage for the bound pack and allows the same pack to retry', async () => {
      const { store, listPacks, digestStyle, startNative } = await boundFixture();
      startNative
        .mockResolvedValueOnce({ kind: 'storage-full', packId })
        .mockResolvedValueOnce({ kind: 'started', packId });
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'storage-full', packId,
      });
      await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
        kind: 'started', packId,
      });
      expect(startNative.mock.calls[0]).toEqual(startNative.mock.calls[1]);
    });

    it.each([null, { kind: 'started' }, { kind: 'started', packId: operationId },
      { kind: 'storage-full', packId: operationId }])(
      'requires the exact bound ID from the native pack response %j',
      async (reply) => {
        const { store, listPacks, digestStyle, startNative } = await boundFixture();
        startNative.mockResolvedValue(reply);
        await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
          kind: 'conflict',
        });
      },
    );

    it('only submits one native start for concurrent calls on the same repository', async () => {
      const { store, listPacks, digestStyle, startNative } = await boundFixture();
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      startNative.mockImplementation(async () => {
        entered.resolve();
        await finish.promise;
        return { kind: 'started', packId };
      });

      const pending = startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative);
      await entered.promise;
      try {
        await expect(startBoundBackgroundMapPack(store, listPacks, digestStyle, startNative)).resolves.toEqual({
          kind: 'busy',
        });
      } finally {
        finish.resolve();
      }
      await expect(pending).resolves.toEqual({ kind: 'started', packId });
      expect(startNative).toHaveBeenCalledTimes(1);
    });
  });
});

describe('background map metadata verification', () => {
  it('plans a region and returns the four reviewed resource templates', async () => {
    const { bytes, reference } = fixture();
    const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest);
    expect(result.plan.revision).toEqual({ styleSha256: reference.styleSha256, tileVersion });
    expect(result.plan.estimatedTileCount).toBe(64);
    expect(result.tileJsonSha256).toBe(reference.tileJsonSha256);
    expect(result.resources).toEqual({
      vector,
      raster,
      glyphs,
      sprite,
      fontStacks: ['Noto Sans Regular'],
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.resources)).toBe(true);
  });

  it('uses the pinned tile template directly and preserves the other style fields', async () => {
    const { bytes, reference } = fixture();
    const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest);
    expect(JSON.parse(result.offlineStyleJson)).toEqual({
      ...style,
      sources: {
        ne2_shaded: style.sources.ne2_shaded,
        openmaptiles: {
          type: 'vector',
          tiles: [vector],
          scheme: 'xyz',
          bounds: tileJson.bounds,
          minzoom: tileJson.minzoom,
          maxzoom: tileJson.maxzoom,
          attribution: tileJson.attribution,
        },
      },
    });
  });

  it.each(['style', 'tileJson'] as const)(
    'rejects any change to the reviewed %s bytes',
    async (key) => {
      const { bytes, reference } = fixture();
      bytes[key] = Buffer.concat([bytes[key], Buffer.from('\n')]);
      await expect(
        planBackgroundMapFromMetadata(regionId, bytes, reference, digest),
      ).rejects.toMatchObject({ reason: 'digest' });
    },
  );

  it('bounds both inputs before calling the digest', async () => {
    const { bytes, reference } = fixture();
    const observed = vi.fn(digest);
    await expect(
      planBackgroundMapFromMetadata(
        regionId,
        { ...bytes, style: Buffer.alloc(65_537) },
        reference,
        observed,
      ),
    ).rejects.toMatchObject({ reason: 'size' });
    await expect(
      planBackgroundMapFromMetadata(
        regionId,
        { ...bytes, tileJson: Buffer.alloc(0) },
        reference,
        observed,
      ),
    ).rejects.toMatchObject({ reason: 'size' });
    expect(observed).not.toHaveBeenCalled();
  });

  it('copies the documents and revision before waiting on the digest', async () => {
    const { bytes, reference } = fixture();
    const originalTileSha = reference.tileJsonSha256;
    const result = planBackgroundMapFromMetadata(regionId, bytes, reference, async (input) => {
      await Promise.resolve();
      return sha256(input);
    });
    bytes.style.fill(0);
    bytes.tileJson.fill(0);
    reference.tileVersion = '20261026_080012_pt';
    reference.tileJsonSha256 = '0'.repeat(64);
    await expect(result).resolves.toMatchObject({
      plan: { revision: { tileVersion } },
      tileJsonSha256: originalTileSha,
    });
  });

  it.each([
    { ...style, sources: { ...style.sources, extra: { type: 'geojson' } } },
    {
      ...style,
      sources: {
        ...style.sources,
        openmaptiles: { type: 'vector', url: `${origin}/planet?next=elsewhere` },
      },
    },
    {
      ...style,
      sources: {
        ...style.sources,
        ne2_shaded: { ...style.sources.ne2_shaded, tiles: [raster, 'https://other.invalid/tile'] },
      },
    },
    { ...style, sprite: `${sprite}?revision=2` },
    { ...style, sprite: `${sprite}\n` },
    { ...style, glyphs: 'https://other.invalid/fonts/{fontstack}/{range}.pbf' },
    { ...style, imports: [{ id: 'remote', url: 'https://other.invalid/style' }] },
  ])(
    'rejects unsupported style resource declarations even with matching digests',
    async (value) => {
      const { bytes, reference } = fixture(encode(value));
      await expect(
        planBackgroundMapFromMetadata(regionId, bytes, reference, digest),
      ).rejects.toMatchObject({ reason: 'style' });
    },
  );

  it.each([
    { ...tileJson, tiles: [vector.replace(tileVersion, '20261026_080012_pt')] },
    { ...tileJson, tiles: [vector, 'https://other.invalid/tile'] },
    { ...tileJson, tiles: [`${vector}?token=unreviewed`] },
    { ...tileJson, maxzoom: 11 },
    { ...tileJson, minzoom: 9 },
    { ...tileJson, scheme: 'tms' },
    { ...tileJson, attribution: '  ' },
    { ...tileJson, attribution: undefined },
    { ...tileJson, bounds: [-180, -85, 180] },
    { ...tileJson, bounds: [-180, -85, 180, 20] },
    { ...tileJson, bounds: [-181, -85, 180, 85] },
  ])('rejects inconsistent or incomplete tile metadata', async (value) => {
    const { bytes, reference } = fixture(encode(style), encode(value));
    await expect(
      planBackgroundMapFromMetadata(regionId, bytes, reference, digest),
    ).rejects.toMatchObject({ reason: 'tile-json' });
  });

  it('rejects invalid UTF-8 even when its digest matches', async () => {
    const { bytes, reference } = fixture(Buffer.from([0x22, 0xc0, 0x22]));
    await expect(
      planBackgroundMapFromMetadata(regionId, bytes, reference, digest),
    ).rejects.toMatchObject({ reason: 'style' });
  });
});

describe('literal glyph and sprite URLs for verified Liberty metadata', () => {
  it.each([
    [0, 255],
    [44_032, 44_287],
    [65_280, 65_535],
  ])('matches the exact 256-character glyph range %i-%i', async (first, last) => {
    const { bytes, reference } = fixture();
    const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest);
    expect(
      matchBackgroundMapSymbolRequest(
        result,
        `${origin}/fonts/Noto%20Sans%20Regular/${first}-${last}.pbf`,
      ),
    ).toEqual({ kind: 'glyph', font: 'Noto Sans Regular', first, last });
  });

  it.each([
    ['', 1],
    ['@2x', 2],
  ] as const)('matches the %i sprite density', async (suffix, scale) => {
    const { bytes, reference } = fixture();
    const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest);
    for (const format of ['json', 'png']) {
      expect(matchBackgroundMapSymbolRequest(result, `${sprite}${suffix}.${format}`)).toEqual({
        kind: 'sprite',
        scale,
        format,
      });
    }
  });

  it('rejects unlisted stacks, aliases, malformed ranges and modified sprite paths', async () => {
    const { bytes, reference } = fixture();
    const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest);
    const font = `${origin}/fonts/Noto%20Sans%20Regular`;
    for (const url of [
      `${origin}/fonts/Noto%20Sans%20Italic/0-255.pbf`,
      `${origin}/fonts/Noto+Sans+Regular/0-255.pbf`,
      `${origin}/fonts/Noto%2520Sans%2520Regular/0-255.pbf`,
      `${origin}/fonts/Noto%20Sans%20Regular%2COther/0-255.pbf`,
      `${font}/1-256.pbf`,
      `${font}/0-256.pbf`,
      `${font}/00-255.pbf`,
      `${font}/65536-65791.pbf`,
      `${font}/0-255.pbf?x=1`,
      `${sprite}@3x.png`,
      `${sprite}%402x.png`,
      `${sprite}.svg`,
      `${sprite}.json#extra`,
      `${sprite}.png\n`,
      `${sprite.replace('tiles.openfreemap.org', 'tiles.openfreemap.org.invalid')}.png`,
    ])
      expect(matchBackgroundMapSymbolRequest(result, url)).toBeUndefined();
  });
});

function tileUrl(template: string, zoom: number, x: number, y: number) {
  return template.replace('{z}/{x}/{y}', `${zoom}/${x}/${y}`);
}

describe('literal tile URLs for a verified plan', () => {
  it.each(['vector', 'raster'] as const)(
    'includes both boundaries of the %s range',
    async (source) => {
      const { bytes, reference } = fixture();
      const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest);
      const range = result.plan.tileRanges.find((item) => item.source === source)!;
      for (const [x, y] of [
        [range.minX, range.minY],
        [range.maxX, range.maxY],
      ]) {
        const url = tileUrl(result.resources[source], range.zoom, x, y);
        expect(matchBackgroundMapTileRequest(result, url)).toEqual({
          source,
          zoom: range.zoom,
          x,
          y,
        });
      }
      for (const [x, y] of [
        [range.minX - 1, range.minY],
        [range.maxX + 1, range.maxY],
        [range.minX, range.minY - 1],
        [range.maxX, range.maxY + 1],
      ]) {
        expect(
          matchBackgroundMapTileRequest(
            result,
            tileUrl(result.resources[source], range.zoom, x, y),
          ),
        ).toBeUndefined();
      }
    },
  );

  it('uses the selected vector zooms and keeps raster at the planned zoom', async () => {
    const { bytes, reference } = fixture();
    const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest, 10, 11);
    const rasterRange = result.plan.tileRanges.find((item) => item.source === 'raster')!;
    const vectorRange = result.plan.tileRanges.find((item) => item.source === 'vector')!;
    for (const zoom of [9, 12]) {
      expect(
        matchBackgroundMapTileRequest(
          result,
          tileUrl(vector, zoom, vectorRange.minX, vectorRange.minY),
        ),
      ).toBeUndefined();
    }
    expect(
      matchBackgroundMapTileRequest(result, tileUrl(raster, 7, rasterRange.minX, rasterRange.minY)),
    ).toBeUndefined();
    expect(
      matchBackgroundMapTileRequest(result, tileUrl(raster, 6, rasterRange.minX, rasterRange.minY))
        ?.source,
    ).toBe('raster');
  });

  it('rejects alternate origins, versions, encodings and URL decorations', async () => {
    const { bytes, reference } = fixture();
    const result = await planBackgroundMapFromMetadata(regionId, bytes, reference, digest);
    const { zoom, minX, minY } = result.plan.tileRanges[0];
    const url = tileUrl(vector, zoom, minX, minY);
    const original = `${zoom}/${minX}/${minY}`;
    for (const candidate of [
      url.replace('https:', 'http:'),
      url.replace('.org/', '.org:443/'),
      url.replace('.org/', '.org.other.invalid/'),
      url.replace('tiles.openfreemap.org', 'test@tiles.openfreemap.org'),
      url.replace(tileVersion, '20261026_080012_pt'),
      url.replace(original, `0${original}`),
      url.replace(original, `${zoom}%2f${minX}/${minY}`),
      url.replace(original, `${zoom}//${minX}/${minY}`),
      url.replace('.pbf', '\n.pbf'),
      `${url}?token=unreviewed`,
      `${url}#fragment`,
      `${origin}/planet`,
    ])
      expect(matchBackgroundMapTileRequest(result, candidate)).toBeUndefined();
  });
});
