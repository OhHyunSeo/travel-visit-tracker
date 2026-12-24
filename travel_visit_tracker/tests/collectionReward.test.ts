import { describe, expect, it } from 'vitest';
import { collectionStats, newRegionReward, type LiveCollection } from '../src/domain/collection';
import type { Visit } from '../src/domain/types';

const visit: Visit = {
  id: 'v',
  sessionId: 's',
  regionId: 'district',
  source: 'gps',
  startedAt: 10000,
  confirmedAt: 310000,
  deletedAt: null,
};
const waiting = {
  ownerId: 'guest',
  candidate: {
    id: 's',
    regionId: 'district',
    startedAt: 10000,
    lastObservedAt: 300000,
    confirmedAt: null,
  },
  visited: new Set<string>(),
};
const saved = {
  ...waiting,
  candidate: { ...waiting.candidate, lastObservedAt: 310000, confirmedAt: 310000 },
  visited: new Set(['district']),
};

describe('travel collection milestones', () => {
  const pack = new Set(Array.from({ length: 228 }, (_, i) => 'district-' + i));
  const trips = Array.from(pack, (regionId, i) => ({ ...visit, regionId, id: String(i) }));
  it.each([
    [0, 0, 'first', 1],
    [1, 1, 'ten', 9],
    [9, 1, 'ten', 1],
    [10, 2, 'fifty', 40],
    [50, 3, 'hundred', 50],
    [99, 3, 'hundred', 1],
  ] as const)(
    'counts places remaining at %i distinct regions',
    (count, earnedCount, id, remaining) => {
      expect(collectionStats(trips.slice(0, count), pack)).toMatchObject({
        earnedCount,
        nextBadge: { id, remaining },
        visitCount: count,
        revisitCount: 0,
      });
    },
  );
  it('counts return trips separately and recalculates after the last visit is deleted', () => {
    const repeats = [1, 2, 3].map((i) => ({ ...trips[0], id: 'extra-' + i }));
    const active = [...trips.slice(0, 100), ...repeats, { ...visit, regionId: 'unavailable' }];
    expect(collectionStats(active, pack)).toMatchObject({
      count: 100,
      visitCount: 103,
      revisitCount: 3,
      earnedCount: 4,
      nextBadge: null,
    });
    const removed = active.map((v) =>
      v.regionId === trips[0].regionId ? { ...v, deletedAt: 900000 } : v,
    );
    expect(collectionStats(removed, pack)).toMatchObject({
      count: 99,
      visitCount: 99,
      revisitCount: 0,
      earnedCount: 3,
      nextBadge: { id: 'hundred', remaining: 1 },
    });
  });
  it('does not offer an unreachable milestone for a smaller pack', () => {
    expect(collectionStats(trips, new Set([trips[0].regionId]))).toMatchObject({
      earnedCount: 1,
      nextBadge: null,
    });
    expect(collectionStats([], new Set())).toMatchObject({
      earnedCount: 0,
      nextBadge: null,
      percentage: 0,
    });
  });
});

describe('live map collection feedback', () => {
  it.each([
    [1, '첫 발자국'],
    [2, null],
    [10, '동네 탐험가'],
    [50, '여행 수집가'],
    [100, '지도 개척자'],
  ] as const)('uses unique regions to award the badge at %i', (count, badge) => {
    const ids = Array.from({ length: count - 1 }, (_, i) => 'r' + i);
    const previous = { ...waiting, visited: new Set(ids) };
    const current = { ...saved, visited: new Set([...ids, visit.regionId]) };
    expect(newRegionReward(previous, current, [visit])).toEqual({
      ownerId: saved.ownerId,
      regionId: visit.regionId,
      sessionId: visit.sessionId,
      badge,
    });
  });

  it('does not celebrate startup, repeated refresh, revisit, owner change, or a restarted hold', () => {
    const cases: (LiveCollection | null)[] = [
      null,
      saved,
      { ...waiting, candidate: null },
      { ...waiting, visited: saved.visited },
      { ...waiting, ownerId: 'other' },
      { ...waiting, candidate: { ...waiting.candidate, id: 'old' } },
    ];
    for (const before of cases) expect(newRegionReward(before, saved, [visit])).toBeNull();
  });

  it('requires the matching committed GPS visit in the current pack', () => {
    expect(newRegionReward(waiting, { ...saved, visited: new Set() }, [visit])).toBeNull();
    expect(newRegionReward(waiting, saved, [])).toBeNull();
    for (const change of [
      { source: 'development' as const },
      { deletedAt: 400000 },
      { sessionId: 'restore' },
    ])
      expect(newRegionReward(waiting, saved, [{ ...visit, ...change }])).toBeNull();
  });
});
