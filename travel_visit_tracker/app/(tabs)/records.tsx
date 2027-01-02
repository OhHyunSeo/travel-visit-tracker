import { memo, useMemo, useState } from 'react';
import { FlatList, Image, Platform, Text, TextInput, View } from 'react-native';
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
import { restoreEntry } from '../../src/ui/backupSummary';
import { Button } from '../../src/ui/Button';
import { VisitGuide } from '../../src/ui/VisitGuide';
import { colors, radius, sizes, space, styles } from '../../src/ui/theme';

const filters = [
  ['all', '전체'],
  ['photos', '사진 있는 곳'],
  ['revisited', '재방문'],
] as const;

function RecordCover({
  photos,
  regionName,
}: {
  photos: RegionHistory['photos'];
  regionName: string;
}) {
  const [index, setIndex] = useState(0);
  const photo = photos[index];
  if (!photo) {
    const message = '대표 사진을 열 수 없어요. ‘사진과 방문 내역 보기’에서 확인해 주세요.';
    return (
      <Text
        style={styles.body}
        accessibilityLiveRegion="polite"
        accessibilityLabel={`${regionName} ${message}`}
      >
        {message}
      </Text>
    );
  }
  const handleError = () => setIndex((current) => (current === index ? current + 1 : current));
  return (
    <Image
      key={photo.id}
      source={{ uri: photo.uri }}
      style={{ height: 160, borderRadius: radius.photo }}
      accessible
      accessibilityLabel={`${regionName} 대표 사진${index ? ' · 이전 사진' : ''}`}
      onError={handleError}
    />
  );
}

export default function RecordsScreen() {
  const app = useAppStore();
  const { visits, photos, backupOwnerId } = app;
  const { session } = useAuthStore();
  const entry = restoreEntry(session, app);
  const history = useMemo(() => groupRegionHistory(visits, photos), [visits, photos]);
  return (
    <RecordsList
      key={backupOwnerId}
      history={history}
      guest={backupOwnerId === 'guest'}
      restoreNotice={entry?.message}
      restoreAction={entry?.action}
    />
  );
}

// Periodic status refreshes can leave the history and restore notice unchanged.
const RecordsList = memo(function RecordsList({
  history,
  guest,
  restoreNotice,
  restoreAction,
}: {
  history: RegionHistory[];
  guest: boolean;
  restoreNotice?: string;
  restoreAction?: string;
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
            {restoreNotice && restoreAction && (
              <View style={styles.card}>
                <Text style={styles.body} accessibilityLiveRegion="polite">
                  {restoreNotice}
                </Text>
                <Button title={restoreAction} secondary onPress={openRestore} />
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
                  style={[
                    styles.card,
                    styles.text,
                    { minHeight: sizes.touch, padding: space.item },
                  ]}
                />
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.small }}>
                  {filters.map(([value, label]) => (
                    <Button
                      key={value}
                      title={label}
                      selected={filter === value}
                      onPress={() => setFilter(value)}
                    />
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
                <VisitGuide context="records" />
                <Text style={styles.body}>
                  방문이 저장되면 여기에서 여행 사진을 붙일 수 있어요. 다시 찾은 곳은 같은 카드에
                  모아 드려요.
                </Text>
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
          // Keep list decoding bounded even when a whole album is unavailable.
          const covers = group.photos.slice(0, 2);
          const regionName = regionById.get(group.regionId)?.name ?? '기록한 지역';
          return (
            <View style={[styles.card, { marginBottom: space.section }]}>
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
              {covers.length > 0 ? (
                <RecordCover
                  key={JSON.stringify(covers.map(({ id, uri }) => [id, uri]))}
                  photos={covers}
                  regionName={regionName}
                />
              ) : (
                <Text style={styles.body}>
                  {Platform.OS === 'web'
                    ? '휴대폰 앱에서 이 지역에 사진을 붙일 수 있어요.'
                    : '지역 상세에서 방문 사진을 붙일 수 있어요.'}
                </Text>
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
});
