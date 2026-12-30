import type { Photo, Region, Visit } from './types';

export type RegionHistory = {
  regionId: string;
  visits: Visit[];
  photos: Photo[];
  firstVisitedAt: number;
  lastVisitedAt: number;
};

export type HistoryFilter = 'all' | 'photos' | 'revisited';

type SearchableRegion = Pick<Region, 'name' | 'sourceName' | 'province'>;
const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, '');

export function regionMatcher(query: string) {
  const term = normalize(query);
  return (region: SearchableRegion) => {
    if (!term) return true;
    const { province, name, sourceName } = region;
    const area = normalize(province ?? '');
    const district = normalize(
      province && name.startsWith(province + ' ') ? name.slice(province.length + 1) : name,
    );
    return (
      area.includes(term) ||
      district.includes(term) ||
      (area + district).startsWith(term) ||
      normalize(sourceName).includes(term)
    );
  };
}

export function filterRegionHistory(
  history: RegionHistory[],
  regions: ReadonlyMap<string, SearchableRegion>,
  query: string,
  filter: HistoryFilter,
): RegionHistory[] {
  const matches = regionMatcher(query);
  if (!query.trim() && filter === 'all') return history;
  return history.filter((group) => {
    if (filter === 'photos' && !group.photos.length) return false;
    if (filter === 'revisited' && group.visits.length < 2) return false;
    return matches(regions.get(group.regionId) ?? { name: '기록한 지역', sourceName: '' });
  });
}

export function historyForRegion(
  regionId: string,
  visits: Visit[],
  photos: Photo[],
): RegionHistory | undefined {
  const localVisits = visits.filter((visit) => visit.regionId === regionId);
  return localVisits.length ? groupRegionHistory(localVisits, photos)[0] : undefined;
}

export function groupRegionHistory(visits: Visit[], photos: Photo[]): RegionHistory[] {
  const groups = new Map<string, RegionHistory>();
  const visitRegions = new Map<string, string>();
  for (const visit of visits) {
    if (visit.deletedAt !== null) continue;
    let group = groups.get(visit.regionId);
    if (!group) {
      group = {
        regionId: visit.regionId,
        visits: [],
        photos: [],
        firstVisitedAt: visit.confirmedAt,
        lastVisitedAt: visit.confirmedAt,
      };
      groups.set(visit.regionId, group);
    }
    group.visits.push(visit);
    group.firstVisitedAt = Math.min(group.firstVisitedAt, visit.confirmedAt);
    group.lastVisitedAt = Math.max(group.lastVisitedAt, visit.confirmedAt);
    visitRegions.set(visit.id, visit.regionId);
  }
  for (const photo of photos) {
    const regionId = visitRegions.get(photo.visitId);
    if (regionId !== undefined) groups.get(regionId)!.photos.push(photo);
  }
  for (const group of groups.values()) {
    group.visits.sort((a, b) => b.confirmedAt - a.confirmedAt || a.id.localeCompare(b.id));
    group.photos.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }
  return [...groups.values()].sort(
    (a, b) => b.lastVisitedAt - a.lastVisitedAt || a.regionId.localeCompare(b.regionId),
  );
}
