import { backgroundMapUuid, findBackgroundMapPack } from '../domain/backgroundMapPack';
import type { BackgroundMapSha256 } from '../domain/backgroundMapMetadata';
import type {
  BackgroundMapOperationRepository,
  BackgroundMapPackBinding,
} from '../storage/backgroundMapOperationRepository';
import { prepareBackgroundMapOperation, prepareInactiveBackgroundMapPack } from './backgroundMapOperation';

type Store = Pick<BackgroundMapOperationRepository,
  'current' | 'styleForPack' | 'replacement' | 'stageReplacement' | 'bindReplacementPack' |
  'activateReplacement' | 'reserveReplacementRemoval' | 'clearRemovedReplacement'>;
type Pack = { id: string; bounds: unknown; metadata: unknown };
type Inspect = (binding: BackgroundMapPackBinding) => Promise<boolean>;
const changingUnboundReplacements = new WeakSet<Store>();

async function changeUnboundReplacement<T>(store: Store, change: () => Promise<T>) {
  if (changingUnboundReplacements.has(store)) return { kind: 'busy' as const };
  changingUnboundReplacements.add(store);
  try {
    return await change();
  } finally {
    changingUnboundReplacements.delete(store);
  }
}

async function readActive(store: Pick<Store, 'current' | 'styleForPack'>): Promise<BackgroundMapPackBinding | null> {
  const active = await store.current();
  if (!active?.packId) return null;
  const saved = await store.styleForPack(active.packId);
  if (saved && JSON.stringify(saved.metadata) === JSON.stringify(active.metadata))
    return { ...saved, packId: active.packId };
  return null;
}

/** Prepare reviewed metadata beside the displayed pack. This does not call the SDK. */
export async function stageBackgroundMapReplacement(
  store: Store,
  input: Parameters<typeof prepareBackgroundMapOperation>[1],
  digest: BackgroundMapSha256,
  inspectActive: Inspect,
) {
  const active = await readActive(store);
  if (!active || !(await inspectActive(active))) return { kind: 'unavailable' as const };
  return prepareBackgroundMapOperation(
    {
      prepare: (metadata, style) => typeof style === 'string'
        ? store.stageReplacement(active, metadata, style)
        : Promise.resolve(false),
    },
    input,
    digest,
  );
}

/** Reuse the one-pack preparation and start paths against the replacement record. */
export function replacementBackgroundMapStore(store: Store, includePendingRemoval = false) {
  const current = async () => {
    const candidate = await store.replacement();
    return candidate?.removalPending && !includePendingRemoval ? null : candidate;
  };
  return {
    current,
    async styleForPack(packId: string) {
      const candidate = await current();
      return candidate?.packId === packId ? candidate : null;
    },
    async preparedDownloadRecord(metadata: Parameters<Store['stageReplacement']>[1]) {
      const candidate = await current();
      const expected = JSON.stringify(metadata);
      return candidate?.packId === null && JSON.stringify(candidate.metadata) === expected
        ? { metadata: expected, styleJson: candidate.styleJson }
        : null;
    },
    async bindPack(metadata: Parameters<Store['stageReplacement']>[1], packId: string) {
      const active = await readActive(store);
      const candidate = await current();
      if (!active || !candidate || JSON.stringify(candidate.metadata) !== JSON.stringify(metadata))
        return false;
      if (candidate.removalPending) return candidate.packId === packId;
      return store.bindReplacementPack(active, candidate, packId);
    },
    async reservePackRemoval(candidate: BackgroundMapPackBinding) {
      const active = await readActive(store);
      return !!active && active.packId !== candidate.packId && store.reserveReplacementRemoval(active, candidate);
    },
    async clearRemovedPack(metadata: BackgroundMapPackBinding['metadata'], packId: string, styleJson: string) {
      const active = await readActive(store);
      return !!active && store.clearRemovedReplacement(active, { metadata, packId, styleJson });
    },
  };
}

/** Limit the existing pack removal path to the previous version's exact binding. */
export function retiredBackgroundMapStore(store: Pick<BackgroundMapOperationRepository,
  'current' | 'styleForPack' | 'retired' | 'reserveRetiredRemoval' | 'clearRemovedRetired'>) {
  return {
    current: () => store.retired(),
    async styleForPack(packId: string) {
      const previous = await store.retired();
      return previous?.packId === packId ? previous : null;
    },
    async bindPack(metadata: BackgroundMapPackBinding['metadata'], packId: string) {
      const previous = await store.retired();
      return previous?.packId === packId && JSON.stringify(previous.metadata) === JSON.stringify(metadata);
    },
    async reservePackRemoval(previous: BackgroundMapPackBinding) {
      const active = await readActive(store);
      return !!active && store.reserveRetiredRemoval(active, previous);
    },
    async clearRemovedPack(metadata: BackgroundMapPackBinding['metadata'], packId: string, styleJson: string) {
      const active = await readActive(store);
      return !!active && store.clearRemovedRetired(active, { metadata, packId, styleJson });
    },
  };
}

export function prepareInactiveReplacementPack(
  store: Store,
  listPacks: () => Promise<readonly Pack[]>,
  prepareNative: (styleJSON: string, metadataJSON: string) => Promise<unknown>,
) {
  return changeUnboundReplacement(store, () =>
    prepareInactiveBackgroundMapPack(replacementBackgroundMapStore(store), listPacks, prepareNative),
  );
}

/** Clear a preparation only if native confirms it has no pack, including one not yet bound. */
export function discardUnboundBackgroundMapReplacement(
  store: Store & Pick<BackgroundMapOperationRepository, 'clearUnboundReplacement'>,
  operationId: string,
  inspectNative: (styleJSON: string, metadataJSON: string) => Promise<unknown>,
) {
  return changeUnboundReplacement(store, async () => {
    if (!backgroundMapUuid.test(operationId)) return { kind: 'unavailable' as const };
    const candidate = await store.replacement();
    if (candidate?.packId !== null || candidate.metadata.operationId !== operationId || candidate.removalPending)
      return { kind: 'conflict' as const };
    const active = await readActive(store);
    if (!active) return { kind: 'conflict' as const };

    const result = await inspectNative(candidate.styleJson, JSON.stringify(candidate.metadata));
    if (!result || typeof result !== 'object' || !('kind' in result)) return { kind: 'conflict' as const };
    const { kind } = result;
    if (kind === 'busy' || kind === 'unavailable' || kind === 'reload-required') return { kind };
    if (kind !== 'absent' || !('operationId' in result) || result.operationId !== operationId)
      return { kind: 'conflict' as const };

    return (await store.clearUnboundReplacement(active, candidate))
      ? { kind: 'discarded' as const }
      : { kind: 'conflict' as const };
  });
}

/** Publish only an exact completed candidate. No SDK pack is deleted during the switch. */
export async function publishBackgroundMapReplacement(
  store: Store,
  listPacks: () => Promise<readonly Pack[]>,
  inspectCompleted: Inspect,
) {
  const candidate = await store.replacement();
  if (!candidate?.packId || candidate.removalPending) return false;
  const active = await readActive(store);
  if (!active || candidate.packId === active.packId) return false;
  const pending = { ...candidate, packId: candidate.packId };
  if (findBackgroundMapPack(await listPacks(), pending.metadata, pending.packId).kind !== 'found')
    return false;
  if (!(await inspectCompleted(pending))) return false;
  if (findBackgroundMapPack(await listPacks(), pending.metadata, pending.packId).kind !== 'found')
    return false;
  return store.activateReplacement(active, pending);
}
