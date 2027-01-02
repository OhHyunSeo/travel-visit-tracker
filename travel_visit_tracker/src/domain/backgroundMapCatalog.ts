import { regionById, regionPack } from '../data/regions';
import { planBackgroundMap } from './backgroundMapPlan';
import { backgroundMapMetadataMaxBytes, type ReviewedBackgroundMapMetadata } from './backgroundMapMetadata';

type MapRange = Readonly<{ regionId: string; minZoom: number; maxZoom: number }>;
type CatalogRegion = MapRange & Readonly<{ name: string }>;
type Catalog = Readonly<{
  reference: ReviewedBackgroundMapMetadata;
  rawStyle: string;
  rawTileJson: string;
  regions: readonly CatalogRegion[];
}>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Read a bundled list tied to the app's exact boundary revision. */
export function readBackgroundMapCatalog(input: unknown): Catalog | null {
  if (input === null) return null;
  const catalog = object(input);
  const reference = object(catalog?.reference);
  if (
    catalog?.schemaVersion !== 1 || catalog.boundaryPackId !== regionPack.id ||
    catalog.boundaryPackVersion !== regionPack.version ||
    typeof catalog.rawStyle !== 'string' || !catalog.rawStyle ||
    typeof catalog.rawTileJson !== 'string' || !catalog.rawTileJson ||
    catalog.rawStyle.length > backgroundMapMetadataMaxBytes || catalog.rawTileJson.length > backgroundMapMetadataMaxBytes ||
    typeof reference?.styleSha256 !== 'string' || typeof reference.tileVersion !== 'string' ||
    typeof reference.tileJsonSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(reference.tileJsonSha256) ||
    !Array.isArray(catalog.regions) || !catalog.regions.length || catalog.regions.length > regionById.size
  ) return null;

  const verifiedReference = Object.freeze({
    styleSha256: reference.styleSha256,
    tileVersion: reference.tileVersion,
    tileJsonSha256: reference.tileJsonSha256,
  });
  const areas: CatalogRegion[] = [];
  const seen = new Set<string>();
  try {
    for (const entry of catalog.regions) {
      const area = object(entry);
      if (typeof area?.regionId !== 'string' || typeof area.minZoom !== 'number' ||
          typeof area.maxZoom !== 'number' || seen.has(area.regionId)) return null;
      const region = regionById.get(area.regionId);
      if (!region) return null;
      const plan = planBackgroundMap(area.regionId, verifiedReference, area.minZoom, area.maxZoom);
      areas.push(Object.freeze({ regionId: plan.regionId, minZoom: plan.minZoom, maxZoom: plan.maxZoom, name: region.name }));
      seen.add(area.regionId);
    }
  } catch {
    return null;
  }
  return Object.freeze({
    reference: verifiedReference,
    rawStyle: catalog.rawStyle,
    rawTileJson: catalog.rawTileJson,
    regions: Object.freeze(areas),
  });
}

/** Reuse the existing metadata verifier after selecting a range from the reviewed bundle. */
export function selectBackgroundMapCatalogRange(catalog: Catalog | null, range: MapRange) {
  const offer = catalog?.regions.find((entry) => entry.regionId === range.regionId);
  if (!catalog || !offer || !Number.isInteger(range.minZoom) || !Number.isInteger(range.maxZoom) ||
      range.minZoom < offer.minZoom || range.maxZoom > offer.maxZoom || range.minZoom > range.maxZoom)
    return null;

  const encode = new TextEncoder();
  return {
    regionId: offer.regionId,
    minZoom: range.minZoom,
    maxZoom: range.maxZoom,
    reference: catalog.reference,
    bytes: { style: encode.encode(catalog.rawStyle), tileJson: encode.encode(catalog.rawTileJson) },
  };
}
