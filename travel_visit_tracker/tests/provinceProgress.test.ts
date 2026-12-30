import { describe, expect, it } from 'vitest';
import { districtLabels } from '../src/data/korea-adm2.labels';
import { findRegion, regions } from '../src/data/regions';
import { collectionStats, provinceProgress } from '../src/domain/collection';
import { regionMatcher } from '../src/domain/regionHistory';
import type { Visit } from '../src/domain/types';

const ids = new Set(regions.map((r) => r.id));
const group = (visited: Set<string>) => provinceProgress(ids, districtLabels, visited);
const search = (query: string) => regions.filter(regionMatcher(query));
const names = (query: string) =>
  search(query)
    .map((r) => r.name)
    .sort();

describe('collection by province in the bundled 2020 pack', () => {
  it('groups every shape exactly once and never counts the absent district', () => {
    expect(new Set(Object.keys(districtLabels))).toEqual(ids);
    expect(new Set(regions.map((r) => r.name)).size).toBe(228);
    expect(regions.every((r) => /^[가-힣 ]+$/.test(r.name))).toBe(true);
    const empty = group(new Set());
    expect(empty.map((p) => [p.name, p.remaining.length])).toEqual([
      ['서울', 25],
      ['부산', 16],
      ['대구', 8],
      ['인천', 10],
      ['광주', 5],
      ['대전', 5],
      ['울산', 5],
      ['세종', 1],
      ['경기', 31],
      ['강원', 18],
      ['충북', 11],
      ['충남', 15],
      ['전북', 14],
      ['전남', 21],
      ['경북', 23],
      ['경남', 18],
      ['제주', 2],
    ]);
    expect(empty.flatMap((p) => p.collected)).toEqual([]);
    expect(names('영광군')).toEqual([]);
    const complete = group(new Set([...ids, 'not-in-pack']));
    expect(complete.flatMap((p) => p.remaining)).toEqual([]);
    expect(new Set(complete.flatMap((p) => p.collected.map((r) => r.id)))).toEqual(ids);
    expect(provinceProgress(new Set(), districtLabels, ids)).toEqual([]);
  });

  it('keeps the two districts named Gangseo separate across revisits and deletion', () => {
    const seoul = search('서울 강서구')[0],
      busan = search('부산강서구')[0];
    const visit = (regionId: string, i: number): Visit => ({
      id: String(i),
      sessionId: String(i),
      regionId,
      source: 'gps',
      startedAt: i,
      confirmedAt: i + 300000,
      deletedAt: null,
    });
    const visits = [
      visit(seoul.id, 1),
      visit(busan.id, 2),
      visit(seoul.id, 3),
      visit('unavailable', 4),
    ];
    const counts = () => {
      const stats = collectionStats(visits, ids);
      const progress = group(stats.visited);
      expect(progress.flatMap((p) => p.collected).length).toBe(stats.count);
      return progress.slice(0, 2).map((p) => p.collected.map((r) => r.id));
    };
    expect(counts()).toEqual([[seoul.id], [busan.id]]);
    visits[0].deletedAt = 400000;
    expect(counts()).toEqual([[seoul.id], [busan.id]]);
    visits[2].deletedAt = 500000;
    expect(counts()).toEqual([[], [busan.id]]);
  });

  it('matches Korean names, compact province queries and original romanizations', () => {
    expect(names(' GANGSEO-GU ')).toEqual(names('강서구'));
    expect(names('경기  수원')).toEqual(['수원시']);
    expect(names('Sokcho-si')).toEqual(['속초시']);
    expect(names('경북군위')).toEqual(['군위군']);
    expect(names('고성군')).toEqual(['강원 고성군', '경남 고성군']);
    expect(names('서울')).toHaveLength(25);
    expect(names('중구')).toHaveLength(6);
  });

  it('matches across the province boundary only from the start of the province', () => {
    expect(names('남구')).toEqual(['강남구', '광주 남구', '대구 남구', '부산 남구', '울산 남구']);
    expect(names('북구')).toEqual([
      '강북구',
      '광주 북구',
      '대구 북구',
      '부산 북구',
      '성북구',
      '울산 북구',
    ]);
    expect(names('울강')).toEqual([]);
    expect(names('전남구례')).toEqual(['구례군']);
    expect(names('경북 구미')).toEqual(['구미시']);
    expect(names('서울 강서구')).toEqual(['서울 강서구']);
    expect(names('부산강서구')).toEqual(['부산 강서구']);
    expect(names(' GANGSEO-gu ')).toEqual(['부산 강서구', '서울 강서구']);
  });

  it.each([
    [126.85, 37.55, '서울 강서구'],
    [128.91, 35.17, '부산 강서구'],
    [128.47, 38.38, '강원 고성군'],
    [128.32, 34.98, '경남 고성군'],
    [126.99, 37.55, '서울 중구'],
    [128.6, 35.87, '대구 중구'],
    [126.92, 35.18, '광주 북구'],
    [129.36, 35.58, '울산 북구'],
  ] as const)('uses the original geometry for %s,%s (%s)', (x, y, name) => {
    expect(findRegion(x, y)?.name).toBe(name);
  });
});
