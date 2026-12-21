import { describe, expect, it } from 'vitest';
import { newRegionReward, type LiveCollection } from '../src/domain/collection';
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
