import type { Candidate, Visit } from './types';
export const badgeDefinitions = [
  { id: 'first', threshold: 1, name: '첫 발자국', description: '첫 지역을 색칠했어요' },
  { id: 'ten', threshold: 10, name: '동네 탐험가', description: '10개 지역을 방문했어요' },
  { id: 'fifty', threshold: 50, name: '여행 수집가', description: '50개 지역을 방문했어요' },
  { id: 'hundred', threshold: 100, name: '지도 개척자', description: '100개 지역을 방문했어요' },
];
export function collectionStats(visits: Visit[], packRegionIds: Set<string>) {
  const active = visits.filter((v) => v.deletedAt === null && packRegionIds.has(v.regionId));
  const visited = new Set(active.map((v) => v.regionId));
  const badges = badgeDefinitions.map((badge) => ({
    ...badge,
    earned: visited.size >= badge.threshold,
  }));
  const next = badges.find((badge) => !badge.earned && badge.threshold <= packRegionIds.size);
  return {
    visited,
    count: visited.size,
    visitCount: active.length,
    revisitCount: active.length - visited.size,
    total: packRegionIds.size,
    percentage: packRegionIds.size ? (visited.size / packRegionIds.size) * 100 : 0,
    badges,
    earnedCount: badges.filter((badge) => badge.earned).length,
    nextBadge: next ? { ...next, remaining: next.threshold - visited.size } : null,
  };
}

type District = { id: string; name: string };
export type ProvinceProgress = {
  name: string;
  collected: District[];
  remaining: District[];
};

// Count each bundled shape once, regardless of the number of visits to it.
export function provinceProgress(
  ids: ReadonlySet<string>,
  labels: Readonly<Record<string, readonly [string, string]>>,
  visited: ReadonlySet<string>,
) {
  const groups = new Map<string, ProvinceProgress>();
  for (const [id, [province, name]] of Object.entries(labels)) {
    if (!ids.has(id)) continue;
    let group = groups.get(province);
    if (!group) {
      group = { name: province, collected: [], remaining: [] };
      groups.set(province, group);
    }
    (visited.has(id) ? group.collected : group.remaining).push({ id, name });
  }
  return [...groups.values()];
}

export type LiveCollection = {
  ownerId: string;
  candidate: Candidate | null;
  visited: ReadonlySet<string>;
};

// An increase in the collection alone can also come from restoring account data.
export function newRegionReward(
  previous: LiveCollection | null,
  current: LiveCollection,
  visits: readonly Visit[],
) {
  const before = previous?.candidate;
  const now = current.candidate;
  if (
    !previous ||
    !before ||
    !now ||
    previous.ownerId !== current.ownerId ||
    before.confirmedAt !== null ||
    now.confirmedAt === null ||
    before.id !== now.id ||
    before.regionId !== now.regionId ||
    before.startedAt !== now.startedAt ||
    previous.visited.has(now.regionId) ||
    !current.visited.has(now.regionId)
  )
    return null;
  const confirmed = visits.some(
    (visit) =>
      visit.source === 'gps' &&
      visit.deletedAt === null &&
      visit.sessionId === now.id &&
      visit.regionId === now.regionId &&
      visit.confirmedAt === now.confirmedAt &&
      visit.startedAt === now.startedAt,
  );
  if (!confirmed) return null;
  const badge = badgeDefinitions.find(
    (entry) => previous.visited.size < entry.threshold && current.visited.size === entry.threshold,
  );
  return {
    ownerId: current.ownerId,
    sessionId: now.id,
    regionId: now.regionId,
    badge: badge?.name ?? null,
  };
}
