import { StyleSheet, Text, View } from 'react-native';
import { colors, radius, sizes, space, styles } from './theme';

// The province button already announces its progress. Only the overall bar
// needs a separate VoiceOver or TalkBack stop.
export function ProgressTrack({
  count,
  total,
  label,
}: {
  count: number;
  total: number;
  label?: string;
}) {
  const height = label ? sizes.progress : sizes.smallProgress;
  const percent = total ? (100 * count) / total : 0;
  return (
    <View
      accessible={!!label}
      accessibilityRole={label ? 'progressbar' : undefined}
      accessibilityLabel={label}
      accessibilityValue={
        label
          ? { min: 0, max: total, now: count, text: `전체 ${total}곳 중 ${count}곳` }
          : undefined
      }
      style={[sheet.track, { height }]}
    >
      <View style={{ height, width: `${percent}%`, backgroundColor: colors.mint }} />
    </View>
  );
}

export function CollectionBadge({
  name,
  threshold,
  earned,
  next,
}: {
  name: string;
  threshold: number;
  earned: boolean;
  next: boolean;
}) {
  const label = earned ? '획득' : next ? '다음 배지' : '미획득';
  return (
    <View
      accessible
      accessibilityLabel={`${name}, ${label}, 서로 다른 지역 ${threshold}곳 방문`}
      style={[styles.card, sheet.badge, earned && sheet.earned, next && sheet.next]}
    >
      <Text style={[styles.text, { fontWeight: '600' }]}>
        {earned ? '✦' : '◇'} {name}
      </Text>
      <Text style={[styles.chipText, !earned && !next && { color: colors.muted }]}>
        {threshold}곳 · {label}
      </Text>
    </View>
  );
}

const sheet = StyleSheet.create({
  track: { borderRadius: sizes.progress / 2, backgroundColor: colors.border, overflow: 'hidden' },
  badge: {
    flexGrow: 1,
    flexBasis: 138,
    padding: space.item,
    borderRadius: radius.badge,
    gap: space.small,
  },
  earned: { backgroundColor: colors.highlight },
  next: { borderColor: colors.mint },
});
