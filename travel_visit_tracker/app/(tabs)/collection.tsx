import { useMemo, useState } from 'react';
import { router } from 'expo-router';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { districtLabels } from '../../src/data/korea-adm2.labels';
import {
  collectionStats,
  provinceProgress,
  type ProvinceProgress,
} from '../../src/domain/collection';
import { regions, regionPack } from '../../src/data/regions';
import { useAppStore } from '../../src/store/useAppStore';
import { VisitGuide } from '../../src/ui/VisitGuide';
import { colors, styles } from '../../src/ui/theme';
const ids = new Set(regions.map((r) => r.id));
export default function CollectionScreen() {
  const visits = useAppStore((s) => s.visits);
  const owner = useAppStore((s) => s.backupOwnerId);
  const stats = useMemo(() => collectionStats(visits, ids), [visits]);
  const provinces = useMemo(
    () => provinceProgress(ids, districtLabels, stats.visited),
    [stats.visited],
  );
  const reached = provinces.filter((p) => p.collected.length).length;
  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      <ScrollView key={owner} contentContainerStyle={styles.content}>
        <Text style={styles.eyebrow}>COLLECT YOUR WORLD</Text>
        <Text style={styles.title}>나의 수집 현황</Text>
        <View style={styles.card}>
          <View style={{ flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: 6 }}>
            <Text style={[styles.title, { fontSize: 46, lineHeight: 56, color: colors.mint }]}>
              {stats.count}
            </Text>
            <Text style={styles.body}>/ {stats.total} 지역</Text>
          </View>
          <View
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel="방문한 지역"
            accessibilityValue={{
              min: 0,
              max: stats.total,
              now: stats.count,
              text: `전체 ${stats.total}곳 중 ${stats.count}곳`,
            }}
            style={{ height: 8, backgroundColor: colors.border, borderRadius: 4 }}
          >
            <View
              style={{
                height: 8,
                width: `${stats.percentage}%`,
                borderRadius: 4,
                backgroundColor: colors.mint,
              }}
            />
          </View>
          <Text style={styles.body}>
            {stats.percentage.toFixed(1)}% 색칠했어요 · {regionPack.year} 경계 팩 기준
          </Text>
          {stats.count === 0 ? (
            <VisitGuide context="collection" />
          ) : (
            <>
              <Text style={styles.text}>
                총 방문 {stats.visitCount}회 · 재방문 {stats.revisitCount}회
              </Text>
              <Text style={styles.body}>여러 번 다녀온 곳도 배지에는 한 번만 반영돼요.</Text>
            </>
          )}
        </View>
        <View style={{ gap: 8 }}>
          <Text style={styles.heading} accessibilityRole="header">
            발자국 배지 {stats.earnedCount} / {stats.badges.length}
          </Text>
          {stats.nextBadge ? (
            <Text style={styles.text}>
              ‘{stats.nextBadge.name}’까지 새 지역 {stats.nextBadge.remaining}곳 남았어요.
            </Text>
          ) : (
            stats.earnedCount === stats.badges.length && (
              <Text style={[styles.text, { color: colors.mint }]}>
                발자국 배지를 모두 모았어요!
              </Text>
            )
          )}
        </View>
        <View style={sheet.badges}>
          {stats.badges.map((badge) => {
            const next = stats.nextBadge?.id === badge.id;
            const label = badge.earned ? '획득' : next ? '다음 배지' : '미획득';
            return (
              <View
                key={badge.id}
                accessible
                accessibilityLabel={`${badge.name}, ${label}, 서로 다른 지역 ${badge.threshold}곳 방문`}
                style={[styles.card, sheet.badge, next && { borderColor: colors.mint }]}
              >
                <Text style={[styles.text, { fontWeight: '600' }]}>
                  {badge.earned ? '✦' : '◇'} {badge.name}
                </Text>
                <Text style={[styles.chipText, !badge.earned && !next && { color: colors.muted }]}>
                  {badge.threshold}곳 · {label}
                </Text>
              </View>
            );
          })}
        </View>
        <View style={{ gap: 6 }}>
          <Text style={styles.heading} accessibilityRole="header">
            시·도별 수집 현황
          </Text>
          <Text style={styles.body}>
            {reached ? `${provinces.length}개 시·도 중 ${reached}곳에 다녀왔어요. ` : ''}
            시·도를 펼쳐 방문한 곳과 남은 곳을 확인하세요.
          </Text>
        </View>
        <View style={styles.card}>
          {provinces.map((group) => (
            <ProvinceRow key={group.name} group={group} />
          ))}
        </View>
        <Text style={styles.body}>
          {regionPack.year}년 경계 팩에 포함된 {stats.total}곳만 집계해요. 현재 행정구역과 다를 수
          있어요.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

function ProvinceRow({ group }: { group: ProvinceProgress }) {
  const [open, setOpen] = useState(false);
  const count = group.collected.length;
  const total = group.remaining.length + count;
  const percent = (100 * count) / total;
  const value = percent.toFixed(1).replace(/\.0$/, '') + '%';
  const complete = count === total;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${group.name}, ${total}곳 중 ${count}곳 방문, ${value}`}
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => [sheet.summary, pressed && sheet.pressed]}
      >
        <View style={[styles.row, { flexWrap: 'wrap' }]}>
          <Text style={[styles.text, { fontWeight: '600' }]}>{group.name}</Text>
          <View style={sheet.numbers}>
            <Text style={styles.body}>
              {count} / {total}
            </Text>
            <Text style={[styles.chipText, !count && { color: colors.muted }]}>
              {complete ? '완료' : value}
            </Text>
            <Text style={styles.text}>{open ? '−' : '＋'}</Text>
          </View>
        </View>
        <View style={sheet.track}>
          <View style={[sheet.track, { width: `${percent}%`, backgroundColor: colors.mint }]} />
        </View>
      </Pressable>
      {open && (
        <View style={sheet.expanded}>
          {(['collected', 'remaining'] as const).map((kind) => {
            const list = group[kind];
            if (!list.length) return null;
            const visited = kind === 'collected';
            const label = visited ? '다녀온 곳' : '남은 곳';
            return (
              <View key={kind} style={{ gap: 8 }}>
                <Text accessibilityRole="header" style={styles.body}>
                  {label} {list.length}곳
                </Text>
                <View style={sheet.chips}>
                  {list.map(({ id, name }) => (
                    <Pressable
                      key={id}
                      accessibilityRole="button"
                      accessibilityLabel={`${group.name} ${name}, ${visited ? '방문' : '미방문'}, 지역 상세 보기`}
                      onPress={() => router.push({ pathname: '/region/[id]', params: { id } })}
                      style={({ pressed }) => [
                        sheet.district,
                        visited && sheet.visited,
                        pressed && sheet.pressed,
                      ]}
                    >
                      <Text style={[styles.text, visited && { color: colors.mint }]}>{name}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

const sheet = StyleSheet.create({
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  badge: { flexGrow: 1, flexBasis: 138, padding: 14, borderRadius: 16, gap: 8 },
  summary: { minHeight: 56, justifyContent: 'center', gap: 8, paddingVertical: 8 },
  numbers: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 12 },
  track: { height: 6, borderRadius: 3, backgroundColor: colors.border },
  expanded: { gap: 14, paddingTop: 8, paddingBottom: 18 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  district: {
    maxWidth: '100%',
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    justifyContent: 'center',
  },
  visited: { backgroundColor: colors.background, borderColor: colors.mint },
  pressed: { opacity: 0.65 },
});
