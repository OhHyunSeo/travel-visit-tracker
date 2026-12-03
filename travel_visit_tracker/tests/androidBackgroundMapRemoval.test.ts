import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { regions } from '../src/data/regions';
import { createBackgroundMapPackMetadata } from '../src/domain/backgroundMapPack';
import { planBackgroundMap } from '../src/domain/backgroundMapPlan';
import {
  canRemoveInstalledBackgroundMapPack,
  recoverInstalledBackgroundMapOperation,
  removeInstalledBackgroundMapPack,
} from '../src/services/backgroundMapRecovery.native';
import { BackgroundMapOperationRepository } from '../src/storage/backgroundMapOperationRepository';
import { adapter } from './restoreFixture';

const native = vi.hoisted(() => ({
  get: vi.fn(),
  getPacks: vi.fn(),
  getPackStatus: vi.fn(),
  deletePack: vi.fn(),
  openRepository: vi.fn(),
}));
vi.mock('react-native', () => ({
  NativeModules: {},
  Platform: { OS: 'android' },
  TurboModuleRegistry: { get: native.get },
}));
vi.mock('../src/storage/database', () => ({
  getBackgroundMapOperationRepository: native.openRepository,
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: async (_algorithm: string, style: string) =>
    createHash('sha256').update(style).digest('hex'),
}));

const activeId = '1b433638-83b7-4d7b-ae95-63c41f70abcd';
const candidateId = '2b433638-83b7-4d7b-ae95-63c41f70abcd';
const plan = planBackgroundMap(regions[0].id, {
  styleSha256: 'a'.repeat(64),
  tileVersion: '20261028_120000_pt',
});
const candidatePlan = planBackgroundMap(regions[0].id, {
  ...plan.revision, tileVersion: '20261029_120000_pt',
});
const styleJson = '{"version":8}';
const candidateStyle = '{"version":8,"layers":[]}';
const activeMetadata = createBackgroundMapPackMetadata(plan, {
  operationId: '3b433638-83b7-4d7b-ae95-63c41f70abcd',
  tileJsonSha256: 'b'.repeat(64),
  localStyleSha256: createHash('sha256').update(styleJson).digest('hex'),
});
const candidateMetadata = createBackgroundMapPackMetadata(candidatePlan, {
  operationId: '4b433638-83b7-4d7b-ae95-63c41f70abcd',
  tileJsonSha256: 'c'.repeat(64),
  localStyleSha256: createHash('sha256').update(candidateStyle).digest('hex'),
});
const active = { packId: activeId, metadata: activeMetadata, styleJson };
const activePack = { id: activeId, bounds: plan.bounds, metadata: JSON.stringify(activeMetadata) };
const candidatePack = {
  id: candidateId, bounds: candidatePlan.bounds, metadata: JSON.stringify(candidateMetadata),
};

let db: DatabaseSync;
let repository: BackgroundMapOperationRepository;

async function bindCandidate() {
  expect(await repository.bindReplacementPack(active, {
    metadata: candidateMetadata, styleJson: candidateStyle,
  }, candidateId)).toBe(true);
}

beforeEach(async () => {
  vi.resetAllMocks();
  db = new DatabaseSync(':memory:');
  repository = new BackgroundMapOperationRepository(adapter(db));
  await repository.initialize();
  expect(await repository.prepare(active.metadata, active.styleJson)).toBe(true);
  expect(await repository.bindPack(active.metadata, activeId)).toBe(true);
  expect(await repository.stageReplacement(active, candidateMetadata, candidateStyle)).toBe(true);
  await bindCandidate();

  native.openRepository.mockResolvedValue(repository);
  native.get.mockReturnValue({
    getPacks: native.getPacks, getPackStatus: native.getPackStatus, deletePack: native.deletePack,
  });
  native.getPacks.mockResolvedValue([activePack, candidatePack]);
  native.deletePack.mockResolvedValue(null);
  native.getPackStatus.mockImplementation(async (id: string) => ({
    id, state: 'complete', completedResourceCount: 2, requiredResourceCount: 2, completedTileCount: 1,
  }));
});

afterEach(() => db.close());

it('returns the bound candidate through settings recovery and clears only after fresh confirmation', async () => {
  expect(canRemoveInstalledBackgroundMapPack()).toBe(false);
  expect(canRemoveInstalledBackgroundMapPack(true)).toBe(true);
  await expect(recoverInstalledBackgroundMapOperation(true)).resolves.toMatchObject({
    kind: 'complete', packId: activeId, replacement: { kind: 'complete', packId: candidateId },
  });

  const reading = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<typeof activePack[]>();
  native.deletePack.mockImplementationOnce(async () => {
    native.getPacks.mockImplementationOnce(() => {
      reading.resolve();
      return confirmed.promise;
    });
    return null;
  });
  const removing = removeInstalledBackgroundMapPack(candidateId, true);
  await reading.promise;
  try {
    expect(await repository.replacement()).toMatchObject({ packId: candidateId, removalPending: true });
    expect(await repository.activateReplacement(active, {
      packId: candidateId, metadata: candidateMetadata, styleJson: candidateStyle,
    })).toBe(false);
    await expect(removeInstalledBackgroundMapPack(candidateId, true)).resolves.toEqual({ kind: 'busy' });
    expect(native.deletePack).toHaveBeenCalledExactlyOnceWith(candidateId);
  } finally {
    native.getPacks.mockResolvedValue([activePack]);
    confirmed.resolve([activePack]);
    await removing;
  }
  await expect(removing).resolves.toEqual({ kind: 'removed', packId: candidateId });
  expect(await repository.replacement()).toBeNull();
  expect(await repository.styleForPack(activeId)).toEqual({ metadata: activeMetadata, styleJson });
  await expect(recoverInstalledBackgroundMapOperation(true)).resolves.not.toHaveProperty('replacement');
});

it('keeps an unconfirmed candidate retryable and reconciles a candidate already gone without another delete', async () => {
  await expect(removeInstalledBackgroundMapPack(candidateId, true)).resolves.toEqual({ kind: 'conflict' });
  expect(await repository.replacement()).toMatchObject({ packId: candidateId, removalPending: true });
  native.getPacks.mockResolvedValue([activePack]);
  await expect(removeInstalledBackgroundMapPack(candidateId, true)).resolves.toEqual({
    kind: 'removed', packId: candidateId,
  });
  expect(native.deletePack).toHaveBeenCalledExactlyOnceWith(candidateId);
  expect(await repository.replacement()).toBeNull();
});

it('waits for confirmation that the active pack is still stored before clearing the candidate', async () => {
  native.deletePack.mockImplementationOnce(async () => {
    native.getPacks.mockResolvedValue([]);
    return null;
  });
  await expect(removeInstalledBackgroundMapPack(candidateId, true)).resolves.toEqual({ kind: 'conflict' });
  expect(await repository.replacement()).toMatchObject({ packId: candidateId, removalPending: true });
  expect(await repository.current()).toEqual({ metadata: activeMetadata, packId: activeId });
});

it('retains the pending record after a native listing error and permits a retry', async () => {
  native.deletePack.mockImplementationOnce(async () => {
    native.getPacks.mockRejectedValueOnce(new Error('Synthetic listing failure'));
    return null;
  });
  await expect(removeInstalledBackgroundMapPack(candidateId, true)).rejects.toThrow('Synthetic listing failure');
  expect(await repository.replacement()).toMatchObject({ packId: candidateId, removalPending: true });
  native.getPacks.mockResolvedValue([activePack]);
  await expect(removeInstalledBackgroundMapPack(candidateId, true)).resolves.toMatchObject({ kind: 'removed' });
  expect(native.deletePack).toHaveBeenCalledTimes(1);
});

it('rejects the active ID and a selected candidate whose SDK bounds changed', async () => {
  await expect(removeInstalledBackgroundMapPack(activeId)).resolves.toEqual({ kind: 'unavailable' });
  await expect(removeInstalledBackgroundMapPack(activeId, true)).resolves.toEqual({ kind: 'conflict' });
  native.getPacks.mockResolvedValue([activePack, { ...candidatePack, bounds: [0, 0, 1, 1] }]);
  await expect(removeInstalledBackgroundMapPack(candidateId, true)).resolves.toEqual({ kind: 'conflict' });
  expect(native.deletePack).not.toHaveBeenCalled();
  expect(await repository.replacement()).not.toHaveProperty('removalPending');
});

it('leaves a candidate without an SDK binding to the pre-engine discard path', async () => {
  db.exec('UPDATE background_map_operation SET replacement_pack_id=NULL');
  native.getPacks.mockResolvedValue([activePack]);
  await expect(recoverInstalledBackgroundMapOperation(true)).resolves.not.toHaveProperty('replacement');
  await expect(removeInstalledBackgroundMapPack(candidateId, true)).resolves.toEqual({ kind: 'unavailable' });
  expect(native.deletePack).not.toHaveBeenCalled();
  expect(await repository.replacement()).toMatchObject({ packId: null });
});
