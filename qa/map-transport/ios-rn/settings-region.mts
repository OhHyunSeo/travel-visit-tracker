// Derive synthetic inputs from the same public boundary used by the app.
import { regionById, findRegion } from '../../../travel_visit_tracker/src/data/regions.ts';
import type { Region } from '../../../travel_visit_tracker/src/domain/types.ts';
import { boundaryDistance } from '../../../travel_visit_tracker/src/domain/geometry.ts';

const region = regionById.get(process.argv[2]);
if (!region) throw new Error('Unknown region in the bundled boundary data.');
const [west, south, east, north] = region.bounds;

// MapLibre requests the tiles covering the bounds. The product budget includes an extra margin.
const x = (longitude: number) => Math.floor((longitude + 180) / 360 * 256);
const y = (latitude: number) => Math.floor((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) * 128);
const tiles: string[] = [];
for (let column = x(west); column <= x(east); column++)
  for (let row = y(north); row <= y(south); row++) tiles.push(`8/${column}/${row}`);

type Point = [number, number];
function routeInRegion(selected: Region): Point[] {
  const candidates: Point[] = [];
  if (selected.sourceName === 'Sokcho-si') candidates.push([128.5918, 38.2045]);
  candidates.push([(west + east) / 2, (south + north) / 2]);
  for (let row = 1; row < 20; row++)
    for (let column = 1; column < 20; column++)
      candidates.push([west + (east - west) * column / 20, south + (north - south) * row / 20]);

  for (const start of candidates) {
    // This short eastbound route stays inside the boundary throughout the simulated dwell.
    if (boundaryDistance(start, selected.feature.geometry) < 350 || findRegion(...start)?.id !== selected.id) continue;
    const end: Point = [start[0] + 0.0022, start[1]];
    if (findRegion(...end)?.id === selected.id) return [start, end];
  }
  throw new Error('Could not locate an interior synthetic GPS route in this region.');
}
console.log(JSON.stringify({ regionId: region.id, name: region.name, tiles, route: routeInRegion(region) }));
