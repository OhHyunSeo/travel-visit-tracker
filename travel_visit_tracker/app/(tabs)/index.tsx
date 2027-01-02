import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  Modal,
  Platform,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect } from 'expo-router';
import { regions, regionById, regionPack } from '../../src/data/regions';
import { collectionStats, newRegionReward, type LiveCollection } from '../../src/domain/collection';
import type { Candidate } from '../../src/domain/types';
import { dwellPolicy } from '../../src/domain/dwell';
import { regionMatcher } from '../../src/domain/regionHistory';
import type { SavedBackgroundMap } from '../../src/services/backgroundMapDisplay';
import { getSavedBackgroundMap } from '../../src/services/savedBackgroundMap';
import { useAppStore } from '../../src/store/useAppStore';
import { RegionMap } from '../../src/ui/RegionMap';
import { recordingSettings, recordingStatus } from '../../src/ui/recordingStatus';
import { Button } from '../../src/ui/Button';
import { colors, styles } from '../../src/ui/theme';

const packIds = new Set(regions.map((r) => r.id));
export default function MapScreen() {
  const app = useAppStore();
  const recording = recordingStatus(app);
  const { width, height, fontScale } = useWindowDimensions();
  const landscape = width > height && width >= 480;
  const compact = height < 700 || width < 360 || fontScale > 1.15;
  const [selected, select] = useState<string | null>(null),
    [searching, search] = useState(false),
    [query, setQuery] = useState('');
  const [savedMap, setSavedMap] = useState<SavedBackgroundMap | null>(null);
  const [showSavedMap, setShowSavedMap] = useState(false);
  const [savedMapFailed, setSavedMapFailed] = useState(false);
  const background = showSavedMap ? (savedMap ?? undefined) : undefined;

  useFocusEffect(
    useCallback(() => {
      let focused = true;
      setSavedMapFailed(false);
      void getSavedBackgroundMap().then(
        (pack) => {
          if (focused) setSavedMap(pack);
        },
        () => {
          if (focused) setSavedMap(null);
        },
      );
      return () => {
        focused = false;
        setSavedMap(null);
        setShowSavedMap(false);
      };
    }, []),
  );

  const selectRegion = useCallback(
    (id: string) => {
      if (background && background.regionId !== id) setShowSavedMap(false);
      select(id);
    },
    [background],
  );
  const handleBackgroundError = useCallback(() => {
    setShowSavedMap(false);
    setSavedMapFailed(true);
  }, []);
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'android' || selected === null) return;
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        select(null);
        return true;
      });
      return () => subscription.remove();
    }, [selected]),
  );
  const stats = useMemo(() => collectionStats(app.visits, packIds), [app.visits]);
  const firstVisit = !app.recording && app.status === 'off' && stats.count === 0;
  const region = selected ? regionById.get(selected) : undefined;
  const visit = app.visits.find((v) => v.regionId === selected);
  const candidate = app.candidate,
    current = candidate ? regionById.get(candidate.regionId) : undefined;
  const waiting = app.recording && app.status === 'candidate' && candidate?.confirmedAt === null;
  const previous = useRef<LiveCollection | null>(null);
  const [reward, setReward] = useState<ReturnType<typeof newRegionReward>>(null);
  useEffect(() => {
    const next = {
      ownerId: app.backupOwnerId,
      candidate: app.recording ? candidate : null,
      visited: stats.visited,
    };
    const earned = newRegionReward(previous.current, next, app.visits);
    previous.current = next;
    if (earned) setReward(earned);
  }, [app.backupOwnerId, app.recording, app.visits, candidate, stats.visited]);
  useEffect(() => {
    if (!reward) return;
    const timer = setTimeout(() => setReward(null), 8000);
    return () => clearTimeout(timer);
  }, [reward]);
  const celebrating =
    reward &&
    reward.ownerId === app.backupOwnerId &&
    app.recording &&
    app.status === 'confirmed' &&
    reward.sessionId === candidate?.id &&
    reward.regionId === candidate.regionId &&
    stats.visited.has(reward.regionId)
      ? reward
      : null;
  const filtered = useMemo(() => regions.filter(regionMatcher(query)).slice(0, 40), [query]);
  return (
    <SafeAreaView
      edges={['top', 'left', 'right']}
      style={[styles.screen, landscape && { flexDirection: 'row' }]}
    >
      <View style={{ flex: 1, minHeight: landscape ? 0 : compact ? 206 : 338 }}>
        <View style={{ padding: compact ? 12 : 20, gap: 10 }}>
          {!compact && (
            <>
              <Text style={styles.eyebrow}>TRIP PAINTING</Text>
              <Text style={styles.title}>여행으로 채우는 지도</Text>
            </>
          )}
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              {compact && <Text style={styles.heading}>내 지도</Text>}
              {celebrating ? (
                <Text
                  style={[styles.body, { color: colors.mint }]}
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                >
                  {celebrating.badge
                    ? `✦ ${celebrating.badge} 배지 획득`
                    : `${stats.count}번째 지역을 색칠했어요`}
                </Text>
              ) : (
                <Text style={styles.body}>
                  {stats.count} / {stats.total} 지역 · {stats.percentage.toFixed(1)}%
                </Text>
              )}
            </View>
            <Button title="지역 찾기" secondary onPress={() => search(true)} />
          </View>
        </View>
        <RegionMap
          visited={stats.visited}
          pendingId={waiting ? candidate.regionId : undefined}
          highlightedId={celebrating?.regionId}
          selected={selected}
          onSelect={selectRegion}
          background={background}
          onBackgroundError={handleBackgroundError}
        />
      </View>
      <ScrollView
        style={landscape ? { width: '44%', flexGrow: 0 } : { flexGrow: 0 }}
        contentContainerStyle={{ padding: compact ? 12 : 16, gap: 8 }}
      >
        <Text style={[styles.body, { fontSize: 10 }]}>
          {regionPack.attribution} · {regionPack.year} 개발용 경계
        </Text>
        {savedMap && (
          <Button
            title={background ? '경계 지도만 보기' : '저장 지도 보기'}
            secondary
            onPress={() => {
              setSavedMapFailed(false);
              if (!background && selected !== savedMap.regionId) select(null);
              setShowSavedMap(!background);
            }}
          />
        )}
        {savedMapFailed && <Text style={styles.error}>저장 지도를 열지 못했습니다.</Text>}
        {region ? (
          <View style={[styles.card, compact && { padding: 12, gap: 8 }]}>
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={styles.heading}>{region.name}</Text>
                <Text style={styles.body}>
                  {visit
                    ? '방문한 지역'
                    : waiting && candidate.regionId === region.id
                      ? '방문 확인 중'
                      : '아직 색칠하지 않은 지역'}
                </Text>
              </View>
              <Button title="닫기" secondary onPress={() => select(null)} />
            </View>
            {waiting && candidate.regionId === region.id && <DwellProgress candidate={candidate} />}
            {recording.waitingMessage && (
              <Text style={styles.body}>
                {recording.waitingMessage} {recording.waitingHint}
              </Text>
            )}
            <Button
              title={visit ? '사진과 방문 기록 보기' : '지역 상세 보기'}
              onPress={() => router.push({ pathname: '/region/[id]', params: { id: region.id } })}
            />
          </View>
        ) : (
          <View style={[styles.card, compact && { padding: 12, gap: 8 }]}>
            <View style={firstVisit && compact ? { gap: 8 } : styles.row}>
              <View style={firstVisit && compact ? undefined : { flex: 1 }}>
                <Text style={styles.heading}>
                  {firstVisit
                    ? '첫 지역을 색칠해 보세요'
                    : app.recording && current
                      ? current.name
                      : (recording.waitingMessage ?? recording.heading)}
                </Text>
                {recording.foregroundOnly && (
                  <Text style={styles.chipText}>화면을 켠 동안만 기록 중</Text>
                )}
                <Text
                  style={recording.stopPending ? styles.error : styles.body}
                  accessibilityLiveRegion={
                    recording.stopPending || recording.interrupted ? 'polite' : 'none'
                  }
                >
                  {firstVisit && Platform.OS === 'web'
                    ? '지도와 수집 현황을 둘러보세요. 방문 기록은 휴대폰 앱에서 시작할 수 있어요.'
                    : celebrating
                      ? '처음 방문한 지역을 색칠했어요'
                      : (recording.waitingHint ?? (app.message || '5분 이상 머문 지역을 색칠해요'))}
                </Text>
                {waiting && <DwellProgress candidate={candidate} />}
              </View>
              {Platform.OS !== 'web' && (
                <Button
                  title={recording.action}
                  disabled={app.busy}
                  onPress={() =>
                    app.recording || recording.stopPending
                      ? void app.tracking(false)
                      : router.navigate(recordingSettings)
                  }
                />
              )}
            </View>
            {firstVisit && (
              <Button
                title="수집 현황 둘러보기"
                secondary
                onPress={() => router.navigate('/(tabs)/collection')}
              />
            )}
          </View>
        )}
      </ScrollView>
      <Modal
        visible={searching}
        animationType="slide"
        supportedOrientations={['portrait', 'landscape']}
        onRequestClose={() => search(false)}
      >
        <SafeAreaView style={styles.screen} onAccessibilityEscape={() => search(false)}>
          <View style={[styles.row, { paddingHorizontal: 20, paddingVertical: 8 }]}>
            <Text style={[styles.heading, { flex: 1 }]} accessibilityRole="header">
              지역 찾기
            </Text>
            <Button title="닫기" secondary onPress={() => search(false)} />
          </View>
          <ScrollView
            automaticallyAdjustKeyboardInsets
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[styles.content, { paddingTop: 4 }]}
          >
            <TextInput
              accessibilityLabel="지역 이름"
              placeholder="강남구 또는 Gangnam-gu"
              placeholderTextColor={colors.muted}
              value={query}
              onChangeText={setQuery}
              style={[styles.text, styles.card]}
            />
            {filtered.map((r) => (
              <Button
                key={r.id}
                title={`${stats.visited.has(r.id) ? '✓ ' : ''}${r.name}`}
                secondary
                onPress={() => {
                  selectRegion(r.id);
                  search(false);
                }}
              />
            ))}
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

function DwellProgress({ candidate }: { candidate: Candidate }) {
  const targetSeconds = dwellPolicy.dwellMs / 1000;
  const elapsed = Math.min(
    targetSeconds,
    Math.max(0, Math.floor((candidate.lastObservedAt - candidate.startedAt) / 1000)),
  );
  return (
    <View
      accessibilityRole="progressbar"
      accessible
      accessibilityLabel="방문 확인"
      accessibilityValue={{
        min: 0,
        max: targetSeconds,
        now: elapsed,
        text: `${Math.floor(elapsed / 60)}분 ${elapsed % 60}초 / 5분`,
      }}
    >
      <Text style={{ color: colors.amber }}>
        {Math.floor(elapsed / 60)}분 {elapsed % 60}초 / 5분 확인
      </Text>
      <View
        style={{
          height: 5,
          marginTop: 5,
          borderRadius: 3,
          backgroundColor: colors.border,
        }}
      >
        <View
          style={{
            height: 5,
            width: `${(elapsed / targetSeconds) * 100}%`,
            borderRadius: 3,
            backgroundColor: colors.amber,
          }}
        />
      </View>
    </View>
  );
}
