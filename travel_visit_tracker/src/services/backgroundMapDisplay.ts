import type { StyleSpecification } from '@maplibre/maplibre-react-native';
import { backgroundMapOrigin } from '../domain/backgroundMapMetadata';
import type { BackgroundMapPackMetadata } from '../domain/backgroundMapPack';
import { readBackgroundMapPlan } from '../domain/backgroundMapPlan';
import type { BackgroundMapOperationRepository } from '../storage/backgroundMapOperationRepository';

export type SavedBackgroundMap = Readonly<{
  packId: string;
  regionId: string;
  bounds: readonly [number, number, number, number];
  minZoom: number;
  maxZoom: number;
  style: StyleSpecification;
}>;

type DisplayDependencies = {
  canReadSavedMap(): boolean;
  recover(): Promise<{ kind: string; packId?: string }>;
  styleForPack: BackgroundMapOperationRepository['styleForPack'];
  digestStyle(style: string): Promise<string>;
  resolveCompletedStyle?(packId: string, styleJSON: string, metadataJSON: string): Promise<unknown>;
};

export async function loadSavedBackgroundMap({
  canReadSavedMap,
  recover,
  styleForPack,
  digestStyle,
  resolveCompletedStyle,
}: DisplayDependencies): Promise<SavedBackgroundMap | null> {
  if (!canReadSavedMap()) return null;
  const status = await recover();
  if (status.kind !== 'complete' || !status.packId) return null;

  const saved = await styleForPack(status.packId);
  if (!saved || (await digestStyle(saved.styleJson)) !== saved.metadata.localStyleSha256)
    return null;
  const original = readDisplayStyle(saved.styleJson);
  if (!original) return null;

  let style = original;
  let usesOperationAliases = false;
  if (resolveCompletedStyle) {
    let raw: unknown;
    try {
      raw = await resolveCompletedStyle(
        status.packId,
        saved.styleJson,
        JSON.stringify(saved.metadata),
      );
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const resolved = raw as Record<string, unknown>;
    if (resolved.kind === 'alias') {
      if (typeof resolved.styleJSON !== 'string' || resolved.styleJSON.length > 128 * 1024)
        return null;
      const alias = readDisplayStyle(resolved.styleJSON);
      if (!alias || !matchesOperationAddresses(alias, original, saved.metadata)) return null;
      style = alias;
      usesOperationAliases = true;
    } else if (resolved.kind !== 'legacy' || Object.keys(resolved).length !== 1) {
      return null;
    }
  }
  if (!canReadSavedMap()) return null;

  const { regionId, bounds, minZoom, maxZoom } = readBackgroundMapPlan(saved.metadata.plan);
  // The viewport can straddle a tile boundary even with a constrained camera center.
  // Keep the verified resource URLs and restrict the renderer's tile coverage to the pack.
  const tileBounds: [number, number, number, number] = [...bounds];
  const sources = Object.fromEntries(
    Object.entries(style.sources).map(([id, source]) => {
      if (source?.type === 'vector' && usesOperationAliases) {
        // The operation stores vector tiles from the pack's minimum zoom upward.
        return [
          id,
          { ...source, bounds: tileBounds, minzoom: Math.max(source.minzoom ?? 0, minZoom) },
        ];
      }
      if (source?.type === 'vector' || source?.type === 'raster') {
        return [id, { ...source, bounds: tileBounds }];
      }
      return [id, source];
    }),
  );
  return {
    packId: status.packId,
    regionId,
    bounds,
    minZoom,
    maxZoom,
    style: { ...style, sources },
  };
}

function readDisplayStyle(json: string): StyleSpecification | null {
  let style: StyleSpecification | null;
  try {
    style = JSON.parse(json) as StyleSpecification | null;
  } catch {
    return null;
  }
  if (
    !style ||
    style.version !== 8 ||
    !style.sources ||
    typeof style.sources !== 'object' ||
    Array.isArray(style.sources) ||
    Object.hasOwn(style.sources, 'regions') ||
    !Array.isArray(style.layers) ||
    style.layers.some(
      (layer) =>
        !layer ||
        typeof layer.id !== 'string' ||
        layer.id === 'region-fill' ||
        layer.id === 'region-border',
    )
  )
    return null;
  return style;
}

function matchesOperationAddresses(
  alias: StyleSpecification,
  original: StyleSpecification,
  metadata: BackgroundMapPackMetadata,
): boolean {
  const root = `https://offline-style.trip-painting.invalid/v2/${metadata.operationId}/${metadata.localStyleSha256}/resource`;
  const matches = (actual: unknown, saved: unknown) =>
    typeof saved === 'string' &&
    saved.startsWith(`${backgroundMapOrigin}/`) &&
    actual === root + saved.slice(backgroundMapOrigin.length);
  const matchesTiles = (name: string, type: 'vector' | 'raster') => {
    const expected = original.sources[name];
    const received = alias.sources[name];
    return (
      expected?.type === type &&
      received?.type === type &&
      !Object.hasOwn(received, 'url') &&
      Array.isArray(expected.tiles) &&
      expected.tiles.length === 1 &&
      Array.isArray(received.tiles) &&
      received.tiles.length === 1 &&
      matches(received.tiles[0], expected.tiles[0])
    );
  };
  return (
    Object.keys(alias.sources).length === 2 &&
    matches(alias.glyphs, original.glyphs) &&
    matches(alias.sprite, original.sprite) &&
    matchesTiles('openmaptiles', 'vector') &&
    matchesTiles('ne2_shaded', 'raster')
  );
}
