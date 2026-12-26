import { ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { collectionStats } from '../../src/domain/collection';
import { regions, regionPack } from '../../src/data/regions';
import { useAppStore } from '../../src/store/useAppStore';
import { colors, styles } from '../../src/ui/theme';
const ids = new Set(regions.map((r) => r.id));
export default function CollectionScreen() {
  const stats = collectionStats(
    useAppStore((s) => s.visits),
    ids,
  );
  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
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
          <Text style={styles.text}>
            총 방문 {stats.visitCount}회 · 재방문 {stats.revisitCount}회
          </Text>
          <Text style={styles.body}>여러 번 다녀온 곳도 배지에는 한 번만 반영돼요.</Text>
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
        {stats.badges.map((badge) => (
          <View
            key={badge.id}
            style={[styles.card, stats.nextBadge?.id === badge.id && { borderColor: colors.mint }]}
          >
            <View style={[styles.row, { flexWrap: 'wrap' }]}>
              <Text style={[styles.heading, { flexShrink: 1 }]}>
                {badge.earned ? '✦' : '◇'} {badge.name}
              </Text>
              <Text style={[styles.chipText, !badge.earned && { color: colors.muted }]}>
                {badge.earned ? '획득' : stats.nextBadge?.id === badge.id ? '다음 배지' : '미획득'}
              </Text>
            </View>
            <Text style={styles.body}>
              {badge.earned
                ? badge.description
                : `서로 다른 지역 ${badge.threshold}곳 방문 · 현재 ${stats.count}곳`}
            </Text>
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}
