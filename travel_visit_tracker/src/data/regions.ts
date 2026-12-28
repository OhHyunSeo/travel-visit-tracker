import type { FeatureCollection, Polygon, MultiPolygon } from 'geojson';
import data from './korea-adm2.json';
import metadata from './korea-adm2.metadata.json';
import { containsPoint, geometryBounds } from '../domain/geometry';
import type { Region } from '../domain/types';
import { districtLabels } from './korea-adm2.labels';

const nameCounts = new Map<string, number>();
for (const [, district] of Object.values(districtLabels))
  nameCounts.set(district, (nameCounts.get(district) ?? 0) + 1);

type SourceProps = { shapeID: string; shapeName: string };
const source = data as unknown as FeatureCollection<Polygon | MultiPolygon, SourceProps>;
export const regions: Region[] = source.features.map((feature) => {
  const id = `gb:${feature.properties.shapeID}`;
  const [province, district] = districtLabels[id] ?? [undefined, feature.properties.shapeName];
  const name =
    province && (nameCounts.get(district) ?? 0) > 1 ? `${province} ${district}` : district;
  return {
    id,
    province,
    name,
    sourceName: feature.properties.shapeName,
    bounds: geometryBounds(feature.geometry),
    feature: {
      type: 'Feature',
      id,
      geometry: feature.geometry,
      properties: { regionId: id, name, sourceName: feature.properties.shapeName },
    },
  };
});
export const regionById = new Map(regions.map((r) => [r.id, r]));
export const regionPack = {
  id: metadata.boundaryID,
  version: `${metadata.boundaryYearRepresented}-${metadata.downloadedSha256.slice(0, 12)}`,
  count: metadata.downloadedFeatureCount,
  year: metadata.boundaryYearRepresented,
  attribution: 'geoBoundaries / citypopulation.de · CC BY 3.0',
};

export function findRegion(longitude: number, latitude: number): Region | undefined {
  return regions.find(
    (r) =>
      longitude >= r.bounds[0] &&
      longitude <= r.bounds[2] &&
      latitude >= r.bounds[1] &&
      latitude <= r.bounds[3] &&
      containsPoint([longitude, latitude], r.feature.geometry),
  );
}
