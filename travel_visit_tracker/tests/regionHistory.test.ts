import { describe, expect, it } from 'vitest';
import {
  filterRegionHistory,
  groupRegionHistory,
  historyForRegion,
} from '../src/domain/regionHistory';
import { collectionStats } from '../src/domain/collection';
import type { Photo, Visit } from '../src/domain/types';

const visit = (id: string, regionId: string, confirmedAt: number): Visit => ({
  id,
  regionId,
  confirmedAt,
  sessionId: `session-${id}`,
  startedAt: confirmedAt - 300000,
  source: 'gps',
  deletedAt: null,
});
const photo = (id: string, visitId: string, createdAt: number): Photo => ({
  id,
  visitId,
  createdAt,
  uri: `file:///${id}.jpg`,
});

describe('searching saved trips', () => {
  const names = new Map([
    ['A', { name: '서울 강서구', sourceName: 'Gangseo-gu' }],
    ['B', { name: '부산 강서구', sourceName: 'Gangseo-gu' }],
  ]);
  const groups = groupRegionHistory(
    [
      visit('a', 'A', 200),
      visit('a2', 'A', 300),
      visit('b', 'B', 400),
      { ...visit('removed', 'B', 450), deletedAt: 490 },
      visit('legacy', 'C', 500),
    ],
    [photo('older', 'a', 210), photo('removed', 'removed', 470)],
  );
  it('finds both namesakes or one city without changing the latest-first order', () => {
    expect(filterRegionHistory(groups, names, '   ', 'all')).toBe(groups);
    for (const query of ['강서구', ' GANGSEO-gu '])
      expect(filterRegionHistory(groups, names, query, 'all').map((g) => g.regionId)).toEqual([
        'B',
        'A',
      ]);
    expect(filterRegionHistory(groups, names, '서울강서', 'all')).toEqual([groups[2]]);
    expect(filterRegionHistory(groups, names, '기록한 지역', 'all')).toEqual([groups[0]]);
  });
  it('filters whole regions, preserving photos on earlier visits and excluding removed visits', () => {
    for (const mode of ['photos', 'revisited'] as const) {
      const result = filterRegionHistory(groups, names, '강서', mode);
      expect(result).toEqual([groups[2]]);
      expect(result[0].photos[0].id).toBe('older');
      expect(result[0].visits).toHaveLength(2);
      expect(filterRegionHistory(groups, names, '부산', mode)).toEqual([]);
    }
    expect(groups).toHaveLength(3);
  });
});

describe('region history', () => {
  it('opens only the requested region while keeping every photo in the same order as the records list', () => {
    const visits = Array.from({ length: 228 }, (_, i) => visit('v' + i, 'r' + i, 500 - i));
    visits.push(visit('again', 'r1', 700), { ...visit('removed', 'r1', 800), deletedAt: 900 });
    const photos = Array.from({ length: 240 }, (_, i) => photo('p' + i, i % 2 ? 'v1' : 'again', i));
    photos.push(photo('deleted', 'removed', 250), photo('outside', 'v2', 260));
    const detail = historyForRegion('r1', visits, photos);
    expect(detail).toEqual(groupRegionHistory(visits, photos)[0]);
    expect(detail?.photos).toHaveLength(240);
    expect(detail?.photos[0].id).toBe('p239');
    expect(detail?.photos.at(-1)?.id).toBe('p0');
    expect(historyForRegion('missing', visits, photos)).toBeUndefined();
  });

  it('shows four visits to the same region as one collected region while preserving sessions', () => {
    const visits = [
      visit('a1', 'A', 100),
      visit('a2', 'A', 400),
      visit('a3', 'A', 200),
      visit('a4', 'A', 300),
    ];
    const before = JSON.stringify(visits);
    const result = groupRegionHistory(visits, []);
    expect(result).toHaveLength(1);
    expect(result[0].visits.map((v) => v.id)).toEqual(['a2', 'a4', 'a3', 'a1']);
    expect(result[0].firstVisitedAt).toBe(100);
    expect(result[0].lastVisitedAt).toBe(400);
    expect(collectionStats(visits, new Set(['A', 'B'])).count).toBe(1);
    expect(JSON.stringify(visits)).toBe(before);
  });
  it('orders regions by their latest visit and keeps photos from older sessions', () => {
    const visits = [visit('a1', 'A', 100), visit('b1', 'B', 200), visit('a2', 'A', 300)];
    const photos = [photo('old', 'a1', 110), photo('b', 'b1', 210), photo('new', 'a2', 310)];
    const result = groupRegionHistory(visits, photos);
    expect(result.map((g) => g.regionId)).toEqual(['A', 'B']);
    expect(result[0].photos.map((p) => p.id)).toEqual(['new', 'old']);
    expect(result[1].photos.map((p) => p.id)).toEqual(['b']);
    expect(photos.map((p) => p.id)).toEqual(['old', 'b', 'new']);
  });
  it('retains the region after one session is deleted and removes it after the last deletion', () => {
    const deleted = { ...visit('a1', 'A', 100), deletedAt: 400 };
    const active = visit('a2', 'A', 200);
    const photos = [
      photo('deleted', deleted.id, 110),
      photo('active', active.id, 210),
      photo('orphan', 'missing', 500),
    ];
    const result = groupRegionHistory([deleted, active], photos);
    expect(result).toHaveLength(1);
    expect(result[0].visits.map((v) => v.id)).toEqual(['a2']);
    expect(result[0].photos.map((p) => p.id)).toEqual(['active']);
    expect(result[0].firstVisitedAt).toBe(200);
    expect(groupRegionHistory([deleted, { ...active, deletedAt: 500 }], photos)).toEqual([]);
  });
});
