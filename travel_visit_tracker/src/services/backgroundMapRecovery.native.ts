import { NativeModules, Platform, TurboModuleRegistry, type TurboModule } from 'react-native';
import { CryptoDigestAlgorithm, digest, digestStringAsync } from 'expo-crypto';
import {
  backgroundMapUuid,
  findBackgroundMapPack,
  readBackgroundMapPackMetadata,
} from '../domain/backgroundMapPack';
import { getBackgroundMapOperationRepository } from '../storage/database';
import type { BackgroundMapPackBinding } from '../storage/backgroundMapOperationRepository';
import { loadSavedBackgroundMap } from './backgroundMapDisplay';
import {
  prepareInactiveBackgroundMapPack,
  recoverBackgroundMapOperation,
  removeBoundBackgroundMapPack,
  startBoundBackgroundMapPack,
} from './backgroundMapOperation';
import {
  publishBackgroundMapReplacement,
  replacementBackgroundMapStore,
  stageBackgroundMapReplacement,
} from './backgroundMapReplacement';

interface NativeOfflineMaps extends TurboModule {
  getPacks(): Promise<unknown>;
  getPackStatus(id: string): Promise<unknown>;
  deletePack?(id: string): Promise<unknown>;
}

type PackPreparationModule = {
  prepareInactivePack(styleJSON: string, metadataJSON: string): Promise<unknown>;
};

type PackStartModule = {
  startPreparedPack(packId: string, styleJSON: string, metadataJSON: string): Promise<unknown>;
  stopPreparedPack?(packId: string): Promise<unknown>;
  storageFullForPack?(packId: string): Promise<unknown>;
  removeStoredPack?(packId: string, styleJSON: string, metadataJSON: string): Promise<unknown>;
};

function nativePackStart(): PackStartModule | undefined {
  if (Platform.OS !== 'ios') return undefined;
  const module = NativeModules.TripPaintingOfflineMaps;
  if (
    typeof module?.startPreparedPack === 'function' &&
    typeof module.canStartPreparedPack === 'function' &&
    module.canStartPreparedPack() === true
  )
    return module;
  return undefined;
}

export function canStartInstalledBackgroundMapPack() {
  return nativePackStart() !== undefined;
}

export async function startInstalledBackgroundMapPack(replacement = false) {
  const module = nativePackStart();
  if (!module) return { kind: 'unavailable' as const };
  const repository = await getBackgroundMapOperationRepository();
  return startBoundBackgroundMapPack(
    replacement ? replacementBackgroundMapStore(repository) : repository,
    listNativePacks,
    (style) => digestStringAsync(CryptoDigestAlgorithm.SHA256, style),
    (id, style, metadata) => module.startPreparedPack(id, style, metadata),
  );
}

export function canStopInstalledBackgroundMapPack() {
  return typeof nativePackStart()?.stopPreparedPack === 'function';
}

export async function stopInstalledBackgroundMapPack(packId: string) {
  const module = nativePackStart();
  if (typeof module?.stopPreparedPack !== 'function' || !backgroundMapUuid.test(packId))
    return { kind: 'unavailable' as const };

  const response = await module.stopPreparedPack(packId);
  if (response && typeof response === 'object' && 'kind' in response) {
    if (response.kind === 'busy') return { kind: 'busy' as const };
    if (response.kind === 'stopped' && 'packId' in response && response.packId === packId)
      return { kind: 'stopped' as const, packId };
  }
  return { kind: 'unavailable' as const };
}

function androidCandidateDelete() {
  if (Platform.OS !== 'android') return undefined;
  const module = TurboModuleRegistry.get<NativeOfflineMaps>('MLRNOfflineModule');
  const deletePack = module?.deletePack;
  return typeof module?.getPacks === 'function' && typeof deletePack === 'function'
    ? (id: string) => deletePack.call(module, id)
    : undefined;
}

let removingAndroidCandidate = false;

export function canRemoveInstalledBackgroundMapPack(replacement = false) {
  if (Platform.OS === 'android') return replacement && androidCandidateDelete() !== undefined;
  return typeof nativePackStart()?.removeStoredPack === 'function';
}

export async function removeInstalledBackgroundMapPack(packId: string, replacement = false) {
  if (!backgroundMapUuid.test(packId)) return { kind: 'unavailable' as const };
  if (Platform.OS === 'android') {
    const deletePack = replacement ? androidCandidateDelete() : undefined;
    if (!deletePack) return { kind: 'unavailable' as const };
    if (removingAndroidCandidate) return { kind: 'busy' as const };
    removingAndroidCandidate = true;
    try {
      const repository = await getBackgroundMapOperationRepository();
      return await removeBoundBackgroundMapPack(
        replacementBackgroundMapStore(repository, true),
        packId,
        listNativePacks,
        (style) => digestStringAsync(CryptoDigestAlgorithm.SHA256, style),
        async (id, _style, metadataJSON) => {
          // The SDK can resolve deletion even if the ID was absent. Use fresh lists after reservation.
          const active = await repository.current();
          if (!active?.packId || active.packId === id) return { kind: 'conflict' };
          const metadata = readBackgroundMapPackMetadata(JSON.parse(metadataJSON));
          const before = await listNativePacks();
          if (findBackgroundMapPack(before, active.metadata, active.packId).kind !== 'found')
            return { kind: 'conflict' };
          const match = findBackgroundMapPack(before, metadata, id);
          if (match.kind === 'conflict') return match;
          if (match.kind === 'missing') return { kind: 'missing', packId: id };
          await deletePack(id);
          const after = await listNativePacks();
          return findBackgroundMapPack(after, metadata, id).kind === 'missing' &&
            findBackgroundMapPack(after, active.metadata, active.packId).kind === 'found'
            ? { kind: 'removed', packId: id }
            : { kind: 'conflict' };
        },
      );
    } finally {
      removingAndroidCandidate = false;
    }
  }

  const module = nativePackStart();
  const remove = module?.removeStoredPack;
  if (typeof remove !== 'function') return { kind: 'unavailable' as const };
  const repository = await getBackgroundMapOperationRepository();
  return removeBoundBackgroundMapPack(
    replacement ? replacementBackgroundMapStore(repository, true) : repository,
    packId,
    listNativePacks,
    (style) => digestStringAsync(CryptoDigestAlgorithm.SHA256, style),
    (id, style, metadata) => remove.call(module, id, style, metadata),
  );
}

function nativePackPreparation(): PackPreparationModule | undefined {
  if (Platform.OS !== 'ios') return undefined;
  const module = NativeModules.TripPaintingOfflineMaps;
  return typeof module?.prepareInactivePack === 'function' ? module : undefined;
}

export function canPrepareInstalledBackgroundMapPack() {
  return nativePackPreparation() !== undefined;
}

export async function prepareInstalledBackgroundMapPack(replacement = false) {
  const module = nativePackPreparation();
  if (!module || (replacement && !nativePackStart())) return { kind: 'unavailable' as const };
  const repository = await getBackgroundMapOperationRepository();
  return prepareInactiveBackgroundMapPack(
    replacement ? replacementBackgroundMapStore(repository) : repository,
    listNativePacks,
    (style, metadata) => module.prepareInactivePack(style, metadata),
  );
}

export async function stageInstalledBackgroundMapReplacement(
  input: Parameters<typeof stageBackgroundMapReplacement>[1],
) {
  if (!nativePackStart()) return { kind: 'unavailable' as const };
  const repository = await getBackgroundMapOperationRepository();
  return stageBackgroundMapReplacement(
    repository,
    input,
    async (bytes) => Array.from(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, Uint8Array.from(bytes))))
      .map((value) => value.toString(16).padStart(2, '0')).join(''),
    (binding) => inspectCompletedInstalledBackgroundMap(binding, false),
  );
}

function nativeOfflineMaps() {
  // The public JS OfflineManager caches its first list. Recovery needs a fresh native listing.
  const module = TurboModuleRegistry.get<NativeOfflineMaps>('MLRNOfflineModule');
  if (!module) throw new Error('Native background map listing is unavailable');
  return module;
}

async function listNativePacks() {
  const packs = await nativeOfflineMaps().getPacks();
  if (!Array.isArray(packs)) throw new Error('Invalid native background map listing');
  return packs.map((pack: unknown) => {
    if (!pack || typeof pack !== 'object') throw new Error('Invalid native background map pack');
    const { id, bounds, metadata } = pack as Record<string, unknown>;
    if (typeof id !== 'string' || typeof metadata !== 'string' || metadata.length > 64 * 1024)
      throw new Error('Invalid native background map pack');
    return { id, bounds, metadata: JSON.parse(metadata) as unknown };
  });
}

/** Read the current SDK list only when a saved operation needs to be reconciled. */
export async function recoverInstalledBackgroundMapOperation(includeReplacement = false) {
  const repository = await getBackgroundMapOperationRepository();
  const native = NativeModules.TripPaintingOfflineMaps;
  const replacementEnabled = nativePackStart() !== undefined;
  if (replacementEnabled && native?.isCacheOnly?.() === true) {
    // A failed replacement check must leave the existing displayed pack available.
    await publishBackgroundMapReplacement(repository, listNativePacks,
      (binding) => inspectCompletedInstalledBackgroundMap(binding, true)).catch(() => false);
  }
  const displayed = await recoverInstalledPack(repository);
  if (includeReplacement && displayed.kind !== 'idle' &&
      (replacementEnabled || androidCandidateDelete() !== undefined)) {
    try {
      const saved = await repository.replacement();
      if (saved && (replacementEnabled || saved.packId)) {
        const candidate = await recoverInstalledPack(replacementBackgroundMapStore(repository, true));
        if (candidate.kind !== 'idle') return {
          ...displayed,
          replacement: {
            ...candidate,
            ...(saved.removalPending ? { removalPending: true as const } : {}),
          },
        };
      }
    } catch {
      // The active map's status is independent of its replacement.
    }
  }
  return displayed;
}

async function recoverInstalledPack(store: Parameters<typeof recoverBackgroundMapOperation>[0]) {
  const result = await recoverBackgroundMapOperation(store, listNativePacks);
  return result.kind === 'found' ? readInstalledPackStatus(result.packId) : result;
}

async function inspectCompletedInstalledBackgroundMap(binding: BackgroundMapPackBinding, requireAlias: boolean) {
  const native = NativeModules.TripPaintingOfflineMaps;
  if (typeof native?.resolveCompletedPackStyle !== 'function') return false;
  return (await loadSavedBackgroundMap({
    canReadSavedMap: () => native.isCacheOnly?.() === true,
    recover: () => readInstalledPackStatus(binding.packId),
    styleForPack: async (id) => id === binding.packId ? binding : null,
    digestStyle: (style) => digestStringAsync(CryptoDigestAlgorithm.SHA256, style),
    resolveCompletedStyle: async (id, style, metadata) => {
      const result = await native.resolveCompletedPackStyle(id, style, metadata);
      return !requireAlias || result?.kind === 'alias' ? result : null;
    },
  })) !== null;
}

async function readInstalledPackStatus(packId: string) {
  const status = await nativeOfflineMaps().getPackStatus(packId);
  if (status === null) return { kind: 'missing-pack' as const, packId };
  if (!status || typeof status !== 'object')
    throw new Error('Invalid native background map status');
  const { id, state, completedResourceCount, requiredResourceCount, completedTileCount } =
    status as Record<string, unknown>;
  // iOS reports UINT64_MAX while the expected size is unknown; Android may report -1.
  const required =
    requiredResourceCount === 2 ** 64 || requiredResourceCount === -1
      ? null
      : requiredResourceCount;
  if (
    id !== packId ||
    !isResourceCount(completedResourceCount) ||
    (required !== null && !isResourceCount(required)) ||
    !isResourceCount(completedTileCount) ||
    completedTileCount > completedResourceCount
  )
    throw new Error('Invalid native background map status');
  const progress = { completedResourceCount, requiredResourceCount: required, completedTileCount };
  if (state === 'inactive' || state === 'active') {
    const module = nativePackStart();
    const storageFull = typeof module?.storageFullForPack === 'function' &&
      (await module.storageFullForPack(packId)) === true;
    return {
      kind: 'incomplete' as const,
      packId,
      downloading: state === 'active',
      ...progress,
      ...(storageFull ? { storageFull: true as const } : {}),
    };
  }
  if (
    state !== 'complete' ||
    required === null ||
    required === 0 ||
    completedTileCount === 0 ||
    completedResourceCount < required
  )
    throw new Error('Invalid native background map completion');
  return { kind: 'complete' as const, packId, ...progress };
}

function isResourceCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
