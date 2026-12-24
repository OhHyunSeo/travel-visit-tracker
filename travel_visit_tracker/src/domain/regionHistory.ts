import type { Photo, Region, Visit } from './types';

export type RegionHistory = {
  regionId: string;
  visits: Visit[];
  photos: Photo[];
  firstVisitedAt: number;
  lastVisitedAt: number;
};

export type HistoryFilter = 'all' | 'photos' | 'revisited';

export function filterRegionHistory(
  history: RegionHistory[],
  regions: ReadonlyMap<string, Pick<Region, 'name' | 'sourceName'>>,
  query: string,
  filter: HistoryFilter,
): RegionHistory[] {
  const term = query.toLowerCase().replace(/\s+/g, '');
  if (!term && filter === 'all') return history;
  return history.filter((group) => {
    if (filter === 'photos' && !group.photos.length) return false;
    if (filter === 'revisited' && group.visits.length < 2) return false;
    if (!term) return true;
    const region = regions.get(group.regionId);
    return [region?.name ?? '기록한 지역', region?.sourceName ?? ''].some((name) =>
      name.toLowerCase().replace(/\s+/g, '').includes(term),
    );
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
