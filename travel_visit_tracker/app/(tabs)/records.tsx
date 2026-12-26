import { useMemo, useState } from 'react';
import { FlatList, Image, Pressable, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { regionById } from '../../src/data/regions';
import {
  filterRegionHistory,
  groupRegionHistory,
  type HistoryFilter,
  type RegionHistory,
} from '../../src/domain/regionHistory';
import { useAppStore } from '../../src/store/useAppStore';
import { useAuthStore } from '../../src/store/useAuthStore';
import { pendingRestoreNotice } from '../../src/ui/backupSummary';
import { Button } from '../../src/ui/Button';
import { colors, styles } from '../../src/ui/theme';

const filters = [
  ['all', '전체'],
  ['photos', '사진 있는 곳'],
  ['revisited', '재방문'],
] as const;

export default function RecordsScreen() {
  const { visits, photos, recording, backupOwnerId, restore } = useAppStore();
  const { session } = useAuthStore();
  const history = useMemo(() => groupRegionHistory(visits, photos), [visits, photos]);
  return (
    <RecordsList
      key={backupOwnerId}
      history={history}
      recording={recording}
      guest={backupOwnerId === 'guest'}
      restoreNotice={pendingRestoreNotice(session, backupOwnerId, restore)}
    />
  );
}

function RecordsList({
  history,
  recording,
  guest,
  restoreNotice,
}: {
  history: RegionHistory[];
  recording: boolean;
  guest: boolean;
  restoreNotice: string | null;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const openRestore = () => router.push({ pathname: '/account', params: { intent: 'restore' } });
  const results = useMemo(
    () => filterRegionHistory(history, regionById, query, filter),
    [history, query, filter],
  );
  const reset = () => {
    setQuery('');
    setFilter('all');
  };
  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      <FlatList
        data={results}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        keyExtractor={(group) => group.regionId}
        initialNumToRender={4}
        maxToRenderPerBatch={4}
        windowSize={5}
        contentContainerStyle={[styles.content, { gap: 0 }]}
        ListHeaderComponent={
          <View style={{ gap: 16, marginBottom: 16 }}>
            <Text style={styles.eyebrow}>YOUR FOOTPRINTS</Text>
            <Text style={styles.title}>여행의 기록</Text>
            {restoreNotice && (
              <View style={styles.card}>
                <Text style={styles.body}>{restoreNotice}</Text>
                <Button title="복원 대기 확인하기" secondary onPress={openRestore} />
              </View>
            )}
            {history.length > 0 && (
              <>
                <TextInput
                  accessibilityLabel="방문 지역 검색"
                  placeholder="방문한 지역 이름으로 검색"
                  placeholderTextColor={colors.muted}
                  value={query}
                  onChangeText={setQuery}
                  autoCorrect={false}
                  autoCapitalize="none"
                  returnKeyType="search"
                  style={[styles.card, styles.text, { minHeight: 48, padding: 12 }]}
                />
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {filters.map(([value, label]) => (
                    <Pressable
                      key={value}
                      accessibilityRole="button"
                      accessibilityState={{ selected: filter === value }}
                      onPress={() => setFilter(value)}
                      style={[
                        styles.button,
                        { paddingHorizontal: 14 },
                        filter !== value && styles.secondary,
                      ]}
                    >
                      <Text style={[styles.buttonText, filter !== value && { color: colors.text }]}>
                        {label}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <Text style={styles.body} accessibilityLiveRegion="polite">
                  {history.length === results.length
                    ? `방문한 지역 ${history.length}곳`
                    : `방문한 ${history.length}곳 중 ${results.length}곳`}
                </Text>
              </>
            )}
          </View>
        }
        ListEmptyComponent={
          history.length > 0 ? (
            <View style={styles.card}>
              <Text style={styles.heading}>조건에 맞는 기록이 없어요</Text>
              <Button title="전체 기록 보기" secondary onPress={reset} />
            </View>
          ) : (
            <View style={{ gap: 16 }}>
              <View style={styles.card}>
                <Text style={styles.heading}>첫 여행을 기다리고 있어요</Text>
                <Text style={styles.body}>
                  {recording
                    ? '기록이 켜져 있어요. 내 지도에서 방문 확인 시간을 볼 수 있습니다.'
                    : '기록 방식을 고르고 한 지역에 5분 이상 머물러 보세요.'}
                </Text>
                <Text style={styles.body}>
                  방문이 저장되면 여기에서 여행 사진을 붙일 수 있어요. 다시 찾은 곳은 같은 카드에
                  모아 드려요.
                </Text>
                <Button
                  title={recording ? '내 지도에서 확인' : '기록 방식 선택'}
                  onPress={() => router.navigate(recording ? '/' : '/(tabs)/settings')}
                />
              </View>
              {!restoreNotice && (
                <View style={styles.card}>
                  <Text style={styles.heading}>이전에 백업한 여행이 있나요?</Text>
                  <Text style={styles.body}>
                    {guest
                      ? '새 여행은 로그인 없이 이 기기에 기록할 수 있어요. 이전 기록을 받으려면 백업한 계정으로 로그인한 뒤 ‘기록 복원하기’를 눌러 주세요.'
                      : '계정 화면에서 ‘기록 복원하기’를 누르면 백업한 방문과 사진을 이 기기로 받을 수 있어요.'}
                  </Text>
                  <Button
                    title={guest ? '로그인하고 복원 준비하기' : '기록 복원 화면 열기'}
                    secondary
                    onPress={openRestore}
                  />
                </View>
              )}
            </View>
          )
        }
        renderItem={({ item: group }) => {
          const photo = group.photos[0];
          const regionName = regionById.get(group.regionId)?.name ?? '기록한 지역';
          return (
            <View style={[styles.card, { marginBottom: 16 }]}>
              <View style={styles.row}>
                <Text style={[styles.heading, { flexShrink: 1 }]}>{regionName}</Text>
                {__DEV__ && group.visits.every((visit) => visit.source === 'development') && (
                  <Text style={styles.chipText}>개발 기록</Text>
                )}
              </View>
              <Text style={{ color: colors.mint }}>
                방문 {group.visits.length}회 · 사진 {group.photos.length}장
              </Text>
              <Text style={styles.body}>
                첫 방문: {new Date(group.firstVisitedAt).toLocaleString('ko-KR')}
              </Text>
              {group.visits.length > 1 && (
                <Text style={styles.body}>
                  최근 방문: {new Date(group.lastVisitedAt).toLocaleString('ko-KR')}
                </Text>
              )}
              {photo && (
                <Image
                  source={{ uri: photo.uri }}
                  style={{ height: 160, borderRadius: 12 }}
                  accessible
                  accessibilityLabel={`${regionName} 대표 사진`}
                />
              )}
              <Button
                title="사진과 방문 내역 보기"
                accessibilityLabel={`${regionName} 사진과 방문 내역 보기`}
                secondary
                onPress={() =>
                  router.push({ pathname: '/region/[id]', params: { id: group.regionId } })
                }
              />
            </View>
          );
        }}
      />
    </SafeAreaView>
  );
}
