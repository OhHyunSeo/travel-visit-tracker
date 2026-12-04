import { beforeEach, describe, expect, it, vi } from 'vitest';
import { regions } from '../src/data/regions';
import { createBackgroundMapPackMetadata } from '../src/domain/backgroundMapPack';
import { planBackgroundMap } from '../src/domain/backgroundMapPlan';
import {
  canPrepareInstalledBackgroundMapPack,
  canRemoveInstalledBackgroundMapPack,
  canStartInstalledBackgroundMapPack,
  canStopInstalledBackgroundMapPack,
  prepareInstalledBackgroundMapPack,
  recoverInstalledBackgroundMapOperation,
  removeInstalledBackgroundMapPack,
  removePreviousInstalledBackgroundMapPack,
  startInstalledBackgroundMapPack,
  stopInstalledBackgroundMapPack,
} from '../src/services/backgroundMapRecovery.native';

const native = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  modules: {
    TripPaintingOfflineMaps: undefined as
      | {
          prepareInactivePack?: ReturnType<typeof vi.fn>;
          canStartPreparedPack?: ReturnType<typeof vi.fn>;
          startPreparedPack?: ReturnType<typeof vi.fn>;
          stopPreparedPack?: ReturnType<typeof vi.fn>;
          storageFullForPack?: ReturnType<typeof vi.fn>;
          removeStoredPack?: ReturnType<typeof vi.fn>;
          isCacheOnly?: ReturnType<typeof vi.fn>;
          resolveCompletedPackStyle?: ReturnType<typeof vi.fn>;
        }
      | undefined,
  },
  get: vi.fn(),
  getPacks: vi.fn(),
  getPackStatus: vi.fn(),
  prepareInactivePack: vi.fn(),
  canStartPreparedPack: vi.fn(),
  startPreparedPack: vi.fn(),
  stopPreparedPack: vi.fn(),
  storageFullForPack: vi.fn(),
  removeStoredPack: vi.fn(),
  digestStyle: vi.fn(),
  openRepository: vi.fn(),
  current: vi.fn(),
  preparedDownloadRecord: vi.fn(),
  styleForPack: vi.fn(),
  bindPack: vi.fn(),
  clearRemovedPack: vi.fn(),
  reservePackRemoval: vi.fn(),
  replacement: vi.fn(),
  retired: vi.fn(),
  reserveRetiredRemoval: vi.fn(),
  clearRemovedRetired: vi.fn(),
  bindReplacementPack: vi.fn(),
  activateReplacement: vi.fn(),
  isCacheOnly: vi.fn(),
  resolveCompletedPackStyle: vi.fn(),
}));
vi.mock('react-native', () => ({
  Platform: native.platform,
  NativeModules: native.modules,
  TurboModuleRegistry: { get: native.get },
}));
vi.mock('../src/storage/database', () => ({
  getBackgroundMapOperationRepository: native.openRepository,
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: native.digestStyle,
}));

const id = '6800ff32-85b5-479a-a4bb-64929a6d5a80';
const plan = planBackgroundMap(regions[0].id, {
  tileVersion: '20261028_120000_pt',
  styleSha256: 'a'.repeat(64),
});
const metadata = createBackgroundMapPackMetadata(plan, {
  operationId: '9729af8d-20ac-42db-ae59-3773944d5530',
  tileJsonSha256: 'b'.repeat(64),
  localStyleSha256: 'c'.repeat(64),
});
const pack = { id, bounds: plan.bounds, metadata: JSON.stringify(metadata) };
const complete = {
  id,
  state: 'complete',
  completedResourceCount: 2,
  requiredResourceCount: 2,
  completedTileCount: 1,
};

beforeEach(() => {
  vi.resetAllMocks();
  native.platform.OS = 'ios';
  native.modules.TripPaintingOfflineMaps = {
    prepareInactivePack: native.prepareInactivePack,
    canStartPreparedPack: native.canStartPreparedPack,
    startPreparedPack: native.startPreparedPack,
    stopPreparedPack: native.stopPreparedPack,
    storageFullForPack: native.storageFullForPack,
    removeStoredPack: native.removeStoredPack,
    isCacheOnly: native.isCacheOnly,
    resolveCompletedPackStyle: native.resolveCompletedPackStyle,
  };
  native.canStartPreparedPack.mockReturnValue(false);
  native.openRepository.mockResolvedValue({
    current: native.current,
    bindPack: native.bindPack,
    preparedDownloadRecord: native.preparedDownloadRecord,
    styleForPack: native.styleForPack,
    clearRemovedPack: native.clearRemovedPack,
    reservePackRemoval: native.reservePackRemoval,
    replacement: native.replacement,
    retired: native.retired,
    reserveRetiredRemoval: native.reserveRetiredRemoval,
    clearRemovedRetired: native.clearRemovedRetired,
    bindReplacementPack: native.bindReplacementPack,
    activateReplacement: native.activateReplacement,
  });
  native.current.mockResolvedValue({ metadata, packId: null });
  native.bindPack.mockResolvedValue(true);
  native.bindReplacementPack.mockResolvedValue(true);
  native.get.mockReturnValue({ getPacks: native.getPacks, getPackStatus: native.getPackStatus });
  native.getPackStatus.mockResolvedValue(complete);
});

it('clears the previous record only when the SDK still shows the current pack and the previous pack is gone', async () => {
  const nextId = '7800ff32-85b5-479a-a4bb-64929a6d5a80';
  const next = createBackgroundMapPackMetadata(plan, { ...metadata, operationId: nextId });
  const currentPack = { id: nextId, bounds: plan.bounds, metadata: JSON.stringify(next) };
  const old = { metadata, packId: id, styleJson: '{"version":8,"name":"previous"}' };
  const active = { metadata: next, packId: nextId, styleJson: '{"version":8,"name":"current"}' };
  native.canStartPreparedPack.mockReturnValue(true);
  native.current.mockResolvedValue(active);
  native.styleForPack.mockResolvedValue(active);
  native.retired.mockResolvedValue(old);
  native.digestStyle.mockResolvedValue(metadata.localStyleSha256);
  native.reserveRetiredRemoval.mockResolvedValue(true);
  native.clearRemovedRetired.mockResolvedValue(true);
  native.removeStoredPack.mockResolvedValue({ kind: 'removed', packId: id });
  native.getPacks.mockResolvedValueOnce([pack, currentPack]).mockResolvedValueOnce([pack, currentPack])
    .mockResolvedValueOnce([]);

  await expect(removePreviousInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'conflict' });
  expect(native.clearRemovedRetired).not.toHaveBeenCalled();

  native.getPacks.mockResolvedValue([currentPack]);
  native.removeStoredPack.mockResolvedValue({ kind: 'missing', packId: id });
  await expect(removePreviousInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'removed', packId: id });
  expect(native.clearRemovedRetired).toHaveBeenCalledExactlyOnceWith(active, old);
});

it('previews the saved range only in the capable settings flow before a pack starts', async () => {
  native.getPacks.mockResolvedValue([]);
  await expect(recoverInstalledBackgroundMapOperation(true)).resolves.toEqual({ kind: 'awaiting-pack' });
  native.canStartPreparedPack.mockReturnValue(true);
  await expect(recoverInstalledBackgroundMapOperation()).resolves.toEqual({ kind: 'awaiting-pack' });
  await expect(recoverInstalledBackgroundMapOperation(true)).resolves.toEqual({
    kind: 'awaiting-pack',
    planPreview: { name: regions[0].name, minZoom: plan.minZoom, maxZoom: plan.maxZoom,
      estimatedTileCount: plan.estimatedTileCount, maxBodyBytes: 50_000_000 },
  });
});

it('removes the selected pack only through the capable iOS bridge', async () => {
  expect(canRemoveInstalledBackgroundMapPack()).toBe(false);
  await expect(removeInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'unavailable' });
  expect(native.removeStoredPack).not.toHaveBeenCalled();
  const styleJson = '{"version":8}';
  native.canStartPreparedPack.mockReturnValue(true);
  native.current.mockResolvedValue({ metadata, packId: id });
  native.styleForPack.mockResolvedValue({ metadata, styleJson });
  native.getPacks.mockResolvedValue([pack]);
  native.digestStyle.mockResolvedValue(metadata.localStyleSha256);
  native.removeStoredPack.mockResolvedValue({ kind: 'removed', packId: id });
  native.clearRemovedPack.mockResolvedValue(true);
  native.reservePackRemoval.mockResolvedValue(true);
  expect(canRemoveInstalledBackgroundMapPack()).toBe(true);
  await expect(removeInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'removed', packId: id });
  expect(native.removeStoredPack).toHaveBeenCalledExactlyOnceWith(id, styleJson, JSON.stringify(metadata));
  expect(native.clearRemovedPack).toHaveBeenCalledExactlyOnceWith(metadata, id, styleJson);
});

describe('explicit start of an installed background map pack', () => {
  it.each(['default iOS', 'Android'] as const)(
    'leaves SQLite, the SDK and hashing untouched when downloads are unavailable on %s',
    async (condition) => {
      if (condition === 'Android') {
        native.platform.OS = 'android';
        native.canStartPreparedPack.mockReturnValue(true);
      }

      expect(canStartInstalledBackgroundMapPack()).toBe(false);
      await expect(startInstalledBackgroundMapPack()).resolves.toEqual({ kind: 'unavailable' });
      expect(native.openRepository).not.toHaveBeenCalled();
      expect(native.get).not.toHaveBeenCalled();
      expect(native.digestStyle).not.toHaveBeenCalled();
      expect(native.startPreparedPack).not.toHaveBeenCalled();
      if (condition === 'Android') expect(native.canStartPreparedPack).not.toHaveBeenCalled();
    },
  );

  it('starts the exact bound pack only on an explicit fixture-capable iOS call', async () => {
    const styleJson = '{\n  "version": 8,\n  "sources": {}\n}';
    native.canStartPreparedPack.mockReturnValue(true);
    native.current.mockResolvedValue({ metadata, packId: id });
    native.styleForPack.mockResolvedValue({ metadata, styleJson });
    native.getPacks.mockResolvedValue([pack]);
    native.getPackStatus.mockResolvedValue({ ...complete, state: 'inactive', completedResourceCount: 0, completedTileCount: 0 });
    native.digestStyle.mockResolvedValue(metadata.localStyleSha256);
    native.startPreparedPack.mockResolvedValue({ kind: 'started', packId: id });

    vi.resetModules();
    const service = await import('../src/services/backgroundMapRecovery.native');
    expect(service.canStartInstalledBackgroundMapPack()).toBe(true);
    expect(native.openRepository).not.toHaveBeenCalled();
    expect(native.get).not.toHaveBeenCalled();
    expect(native.digestStyle).not.toHaveBeenCalled();
    expect(native.startPreparedPack).not.toHaveBeenCalled();

    await expect(service.recoverInstalledBackgroundMapOperation()).resolves.toMatchObject({
      kind: 'incomplete', packId: id, downloading: false,
    });
    expect(native.digestStyle).not.toHaveBeenCalled();
    expect(native.startPreparedPack).not.toHaveBeenCalled();

    await expect(service.startInstalledBackgroundMapPack()).resolves.toEqual({ kind: 'started', packId: id });
    expect(native.digestStyle).toHaveBeenCalledExactlyOnceWith('SHA-256', styleJson);
    expect(native.startPreparedPack).toHaveBeenCalledExactlyOnceWith(id, styleJson, JSON.stringify(metadata));
  });
});

describe('explicit stop of an installed background map pack', () => {
  it.each(['default iOS', 'Android', 'older iOS module'] as const)(
    'does not send a stop for %s',
    async (condition) => {
      if (condition === 'Android') {
        native.platform.OS = 'android';
        native.canStartPreparedPack.mockReturnValue(true);
      } else if (condition === 'older iOS module') {
        native.canStartPreparedPack.mockReturnValue(true);
        delete native.modules.TripPaintingOfflineMaps?.stopPreparedPack;
      }

      expect(canStopInstalledBackgroundMapPack()).toBe(false);
      await expect(stopInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'unavailable' });
      expect(native.stopPreparedPack).not.toHaveBeenCalled();
      expect(native.openRepository).not.toHaveBeenCalled();
      expect(native.get).not.toHaveBeenCalled();
    },
  );

  it('passes only the exact selected pack ID and rejects a mismatched stop reply', async () => {
    native.canStartPreparedPack.mockReturnValue(true);
    native.stopPreparedPack
      .mockResolvedValueOnce({ kind: 'stopped', packId: id })
      .mockResolvedValueOnce({ kind: 'busy' })
      .mockResolvedValueOnce({ kind: 'stopped', packId: metadata.operationId });

    expect(canStopInstalledBackgroundMapPack()).toBe(true);
    await expect(stopInstalledBackgroundMapPack('invalid')).resolves.toEqual({ kind: 'unavailable' });
    expect(native.stopPreparedPack).not.toHaveBeenCalled();
    await expect(stopInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'stopped', packId: id });
    await expect(stopInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'busy' });
    await expect(stopInstalledBackgroundMapPack(id)).resolves.toEqual({ kind: 'unavailable' });
    expect(native.stopPreparedPack.mock.calls).toEqual([[id], [id], [id]]);
    expect(native.openRepository).not.toHaveBeenCalled();
    expect(native.startPreparedPack).not.toHaveBeenCalled();
  });
});

describe('explicit installed background map pack preparation', () => {
  it.each(['Android', 'missing iOS method'] as const)(
    'returns unavailable before touching SQLite or MapLibre on %s',
    async (condition) => {
      if (condition === 'Android') native.platform.OS = 'android';
      else native.modules.TripPaintingOfflineMaps = {};

      expect(canPrepareInstalledBackgroundMapPack()).toBe(false);
      await expect(prepareInstalledBackgroundMapPack()).resolves.toEqual({ kind: 'unavailable' });
      expect(native.openRepository).not.toHaveBeenCalled();
      expect(native.get).not.toHaveBeenCalled();
      expect(native.prepareInactivePack).not.toHaveBeenCalled();
    },
  );

  it('sends the stored style and metadata to iOS only when preparation is explicitly called', async () => {
    const styleJson = '{\n  "version": 8,\n  "sources": {}\n}';
    const metadataJSON = JSON.stringify(metadata);
    native.preparedDownloadRecord.mockResolvedValue({ styleJson, metadata: metadataJSON });
    native.getPacks.mockResolvedValue([]);
    native.prepareInactivePack.mockImplementation(async () => {
      native.getPacks.mockResolvedValue([pack]);
      return { kind: 'prepared', packId: id };
    });

    vi.resetModules();
    const service = await import('../src/services/backgroundMapRecovery.native');
    expect(service.canPrepareInstalledBackgroundMapPack()).toBe(true);
    expect(native.openRepository).not.toHaveBeenCalled();
    expect(native.get).not.toHaveBeenCalled();
    expect(native.prepareInactivePack).not.toHaveBeenCalled();

    await expect(service.recoverInstalledBackgroundMapOperation()).resolves.toEqual({ kind: 'awaiting-pack' });
    expect(native.prepareInactivePack).not.toHaveBeenCalled();
    expect(native.preparedDownloadRecord).not.toHaveBeenCalled();

    await expect(service.prepareInstalledBackgroundMapPack()).resolves.toEqual({ kind: 'prepared', packId: id });
    expect(native.prepareInactivePack).toHaveBeenCalledExactlyOnceWith(styleJson, metadataJSON);
    expect(native.bindPack).toHaveBeenCalledExactlyOnceWith(metadata, id);
  });
});

describe('installed background map recovery', () => {
  it('keeps the displayed map until the replacement has an exact native completed style', async () => {
    const nextId = '7800ff32-85b5-479a-a4bb-64929a6d5a80';
    const nextMetadata = createBackgroundMapPackMetadata(
      planBackgroundMap(plan.regionId, { ...plan.revision, tileVersion: '20261029_120000_pt' }),
      {
        ...metadata,
        operationId: '8739af8d-20ac-42db-ae59-3773944d5530',
        localStyleSha256: 'd'.repeat(64),
      },
    );
    const origin = 'https://tiles.openfreemap.org';
    const styleJson = JSON.stringify({
      version: 8,
      glyphs: `${origin}/fonts/{fontstack}/{range}.pbf`,
      sprite: `${origin}/sprites/fixture/ofm`,
      sources: {
        openmaptiles: { type: 'vector', tiles: [`${origin}/planet/20261029_120000_pt/{z}/{x}/{y}.pbf`] },
        ne2_shaded: { type: 'raster', tiles: [`${origin}/natural_earth/ne2sr/{z}/{x}/{y}.png`] },
      },
      layers: [{ id: 'fixture', type: 'background' }],
    });
    const active = { packId: id, metadata, styleJson: '{"version":8}' };
    const candidate = { packId: nextId, metadata: nextMetadata, styleJson };
    native.current.mockResolvedValue(active);
    native.styleForPack.mockResolvedValue(active);
    native.replacement.mockResolvedValue(candidate);
    native.getPacks.mockResolvedValue([pack, {
      id: nextId, bounds: plan.bounds, metadata: JSON.stringify(nextMetadata),
    }]);
    native.canStartPreparedPack.mockReturnValue(true);
    native.isCacheOnly.mockReturnValue(false);
    native.getPackStatus.mockImplementation(async (packId) =>
      packId === id ? complete : { ...complete, id: packId, state: 'active' });

    await expect(recoverInstalledBackgroundMapOperation(true)).resolves.toMatchObject({
      kind: 'complete', packId: id, replacement: { kind: 'incomplete', packId: nextId, downloading: true },
    });
    expect(native.activateReplacement).not.toHaveBeenCalled();

    native.isCacheOnly.mockReturnValue(true);
    native.getPackStatus.mockImplementation(async (packId) => ({ ...complete, id: packId }));
    native.digestStyle.mockResolvedValue(nextMetadata.localStyleSha256);
    native.resolveCompletedPackStyle.mockResolvedValue({ kind: 'alias', styleJSON: styleJson });
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toMatchObject({ kind: 'complete', packId: id });
    expect(native.activateReplacement).not.toHaveBeenCalled();

    native.resolveCompletedPackStyle.mockResolvedValue({
      kind: 'alias',
      styleJSON: styleJson.replaceAll(origin,
        `https://offline-style.trip-painting.invalid/v2/${nextMetadata.operationId}/${nextMetadata.localStyleSha256}/resource`),
    });
    native.activateReplacement.mockImplementation(async () => {
      native.current.mockResolvedValue(candidate);
      native.replacement.mockResolvedValue(null);
      return true;
    });
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toMatchObject({ kind: 'complete', packId: nextId });
    expect(native.activateReplacement).toHaveBeenCalledExactlyOnceWith(active, candidate);
  });

  it('reads a fresh SDK list on each recovery and can find a newly created pack', async () => {
    native.getPacks.mockResolvedValueOnce([]).mockResolvedValueOnce([pack]);
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toEqual({
      kind: 'awaiting-pack',
    });
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toEqual({
      kind: 'complete',
      packId: id,
      completedResourceCount: 2,
      requiredResourceCount: 2,
      completedTileCount: 1,
    });
    expect(native.getPacks).toHaveBeenCalledTimes(2);
    expect(native.get).toHaveBeenCalledWith('MLRNOfflineModule');
    expect(native.bindPack).toHaveBeenCalledExactlyOnceWith(metadata, id);
  });

  it('leaves the native pack store closed when there is no saved operation', async () => {
    native.current.mockResolvedValue(null);
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toEqual({ kind: 'idle' });
    expect(native.get).not.toHaveBeenCalled();
  });

  it('preserves the pending operation if the native list is unreadable', async () => {
    native.getPacks.mockResolvedValue([{ id, bounds: plan.bounds, metadata: '{truncated' }]);
    await expect(recoverInstalledBackgroundMapOperation()).rejects.toThrow();
    expect(native.bindPack).not.toHaveBeenCalled();
  });

  it('reports an incomplete pack even when the SDK estimates zero remaining work', async () => {
    native.getPacks.mockResolvedValue([pack]);
    native.getPackStatus.mockResolvedValue({ ...complete, state: 'active', percentage: 100 });
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toMatchObject({
      kind: 'incomplete',
      downloading: true,
    });
  });

  it('keeps the same incomplete pack and reports a storage failure only on the capable iOS path', async () => {
    native.getPacks.mockResolvedValue([pack]);
    native.getPackStatus.mockResolvedValue({ ...complete, state: 'inactive' });
    native.canStartPreparedPack.mockReturnValue(true);
    native.storageFullForPack.mockResolvedValue(true);
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toMatchObject({
      kind: 'incomplete', packId: id, downloading: false, storageFull: true, completedTileCount: 1,
    });
    expect(native.storageFullForPack).toHaveBeenCalledExactlyOnceWith(id);
    native.platform.OS = 'android';
    await expect(recoverInstalledBackgroundMapOperation()).resolves.not.toHaveProperty('storageFull');
    expect(native.storageFullForPack).toHaveBeenCalledTimes(1);
  });

  it('reports disappearance during recovery without changing to an unbound operation', async () => {
    native.getPacks.mockResolvedValue([pack]);
    native.getPackStatus.mockResolvedValue(null);
    await expect(recoverInstalledBackgroundMapOperation()).resolves.toEqual({
      kind: 'missing-pack',
      packId: id,
    });
    expect(native.bindPack).toHaveBeenCalledExactlyOnceWith(metadata, id);
  });

  it.each([-1, 2 ** 64])(
    'leaves the total unknown until the SDK knows it',
    async (requiredResourceCount) => {
      native.getPacks.mockResolvedValue([pack]);
      native.getPackStatus.mockResolvedValue({
        ...complete,
        state: 'active',
        requiredResourceCount,
      });
      await expect(recoverInstalledBackgroundMapOperation()).resolves.toMatchObject({
        kind: 'incomplete',
        requiredResourceCount: null,
      });
    },
  );

  it.each([
    { id: 'another-pack' },
    { requiredResourceCount: 0 },
    { completedResourceCount: 1 },
    { completedTileCount: 0 },
  ])(
    'refuses a native completion report with inconsistent identity or resources',
    async (change) => {
      native.getPacks.mockResolvedValue([pack]);
      native.getPackStatus.mockResolvedValue({ ...complete, ...change });
      await expect(recoverInstalledBackgroundMapOperation()).rejects.toThrow();
    },
  );
});
