import { useMemo } from 'react';
import { Alert, Platform, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { regionById } from '../../src/data/regions';
import { historyForRegion } from '../../src/domain/regionHistory';
import { useAppStore } from '../../src/store/useAppStore';
import { Button } from '../../src/ui/Button';
import { RegionPhotos } from '../../src/ui/RegionPhotos';
import { colors, styles } from '../../src/ui/theme';
export default function RegionScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const app = useAppStore();
  const region = regionById.get(id);
  const history = useMemo(
    () => historyForRegion(id, app.visits, app.photos),
    [id, app.visits, app.photos],
  );
  const visits = history?.visits ?? [];
  const photos = history?.photos ?? [];
  const held = new Set(app.restore.heldPhotoIds);
  const heldByVisit = new Map<string, number>();
  for (const photo of photos) {
    if (held.has(photo.id))
      heldByVisit.set(photo.visitId, (heldByVisit.get(photo.visitId) ?? 0) + 1);
  }
  const confirmDelete = (visit: (typeof visits)[number]) => {
    const photoIds = photos.filter((photo) => photo.visitId === visit.id).map((photo) => photo.id);
    const date = new Date(visit.confirmedAt).toLocaleString('ko-KR');
    const target = photoIds.length
      ? `방문 기록과 연결된 사진 ${photoIds.length}장을`
      : '방문 기록을';
    const message = [
      `${date}의 ${target} 여행색칠에서 삭제할까요?`,
      heldByVisit.has(visit.id) &&
        `이 중 ${heldByVisit.get(visit.id)}장은 서버에 백업되지 않았습니다. 삭제하면 이 앱에서 다시 받을 수 없습니다.`,
      photoIds.length > 0 && '기기 사진첩의 원본은 남습니다.',
      visit.source === 'gps' &&
        !heldByVisit.has(visit.id) &&
        app.backupOwnerId !== 'guest' &&
        '다음 방문 백업 때 삭제 요청을 보냅니다. 서버에 저장된 사진 파일은 바로 지워지지 않습니다.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const remove = () => {
      void app.deleteVisit(visit.id, app.backupOwnerId, photoIds);
    };
    if (Platform.OS === 'web') {
      if (window.confirm(message)) remove();
    } else
      Alert.alert('방문 삭제', message, [
        { text: '취소', style: 'cancel' },
        {
          text: '삭제',
          style: 'destructive',
          onPress: remove,
        },
      ]);
  };
  return (
    <SafeAreaView style={styles.screen}>
      <RegionPhotos
        key={JSON.stringify([app.backupOwnerId, id])}
        regionName={region?.name ?? '방문 지역'}
        photos={photos}
        heldPhotoIds={held}
        header={
          <View style={{ gap: 16, marginBottom: 16 }}>
            <Button
              title="지도로 돌아가기"
              secondary
              onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
            />
            <Text style={styles.eyebrow}>A PIECE OF YOUR JOURNEY</Text>
            <Text style={styles.title}>{region?.name ?? '지역을 찾을 수 없습니다'}</Text>
            <Text style={styles.body}>
              {visits.length
                ? '수집한 지역 1개 · 재방문도 이 지역에 모아 두었어요'
                : '아직 방문 기록이 없어요'}
            </Text>
            {region && visits.length === 0 && (
              <View style={styles.card}>
                <Text style={styles.body}>
                  자동 기록을 켜고 이 지역에 5분 이상 머무르면 지도가 색칠됩니다.
                </Text>
              </View>
            )}
            {visits.length > 0 && heldByVisit.has(visits[0].id) && (
              <Text style={{ color: colors.amber }}>
                가장 최근 방문이 서버에서 삭제됐습니다. 새로 붙이는 사진도 이 기기에만 남습니다.
              </Text>
            )}
            {visits.length > 0 && (
              <Button
                title="이 지역에 사진 붙이기"
                disabled={app.busy || Platform.OS === 'web'}
                onPress={() => {
                  void app.addPhoto(visits[0].id, app.backupOwnerId);
                }}
              />
            )}
          </View>
        }
        footer={
          <View style={{ gap: 16 }}>
            {visits.length > 0 && <Text style={styles.heading}>방문 내역 {visits.length}건</Text>}
            {visits.map((visit) => (
              <View key={visit.id} style={styles.card}>
                <Text style={styles.heading}>
                  {new Date(visit.confirmedAt).toLocaleString('ko-KR')}
                </Text>
                <Text style={styles.body}>
                  {visit.source === 'gps'
                    ? '5분 체류 확인'
                    : __DEV__
                      ? '개발용 방문 입력'
                      : '방문 기록'}
                </Text>
                {heldByVisit.has(visit.id) && (
                  <Text style={{ color: colors.amber }}>
                    서버에서 삭제된 방문입니다. 아직 백업하지 못한 사진 {heldByVisit.get(visit.id)}
                    장이 있어 이 기기에 남아 있습니다.
                  </Text>
                )}
                <Button
                  title="이 방문 삭제"
                  secondary
                  disabled={app.busy}
                  onPress={() => confirmDelete(visit)}
                />
              </View>
            ))}
            {__DEV__ && region && (
              <View style={[styles.card, { borderColor: colors.amber }]}>
                <Text style={{ color: colors.amber }}>개발 빌드 전용</Text>
                <Text style={styles.body}>
                  지도 색칠과 저장을 검증하는 입력입니다. 실제 GPS 방문이나 서버 전송으로 취급하지
                  않습니다.
                </Text>
                <Button
                  title="개발용 방문 추가"
                  secondary
                  disabled={app.busy}
                  onPress={() => {
                    void app.developmentVisit(region.id);
                  }}
                />
              </View>
            )}
          </View>
        }
      />
    </SafeAreaView>
  );
}
