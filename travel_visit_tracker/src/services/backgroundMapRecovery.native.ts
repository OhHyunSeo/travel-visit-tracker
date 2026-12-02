import { NativeModules, Platform, TurboModuleRegistry, type TurboModule } from 'react-native';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { backgroundMapUuid } from '../domain/backgroundMapPack';
import { getBackgroundMapOperationRepository } from '../storage/database';
import {
  prepareInactiveBackgroundMapPack,
  recoverBackgroundMapOperation,
  removeBoundBackgroundMapPack,
  startBoundBackgroundMapPack,
} from './backgroundMapOperation';

interface NativeOfflineMaps extends TurboModule {
  getPacks(): Promise<unknown>;
  getPackStatus(id: string): Promise<unknown>;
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

export async function startInstalledBackgroundMapPack() {
  const module = nativePackStart();
  if (!module) return { kind: 'unavailable' as const };
  const repository = await getBackgroundMapOperationRepository();
  return startBoundBackgroundMapPack(
    repository,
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

export function canRemoveInstalledBackgroundMapPack() {
  return typeof nativePackStart()?.removeStoredPack === 'function';
}

export async function removeInstalledBackgroundMapPack(packId: string) {
  const module = nativePackStart();
  const remove = module?.removeStoredPack;
  if (typeof remove !== 'function' || !backgroundMapUuid.test(packId))
    return { kind: 'unavailable' as const };
  const repository = await getBackgroundMapOperationRepository();
  return removeBoundBackgroundMapPack(
    repository,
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

export async function prepareInstalledBackgroundMapPack() {
  const module = nativePackPreparation();
  if (!module) return { kind: 'unavailable' as const };
  const repository = await getBackgroundMapOperationRepository();
  return prepareInactiveBackgroundMapPack(repository, listNativePacks, (style, metadata) =>
    module.prepareInactivePack(style, metadata),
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
export async function recoverInstalledBackgroundMapOperation() {
  const repository = await getBackgroundMapOperationRepository();
  const result = await recoverBackgroundMapOperation(repository, listNativePacks);
  if (result.kind !== 'found') return result;

  const packId = result.packId;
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
