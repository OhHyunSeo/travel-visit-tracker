import { useEffect, useMemo, useState } from 'react';
import { Alert, Platform, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams } from 'expo-router';
import { regionById } from '../../src/data/regions';
import { historyForRegion } from '../../src/domain/regionHistory';
import type { Photo } from '../../src/domain/types';
import { sessionOwner } from '../../src/services/authClient';
import { resolvePhotoUri } from '../../src/services/photos';
import { getRepository } from '../../src/storage/database';
import type { RestoredPhotoFile } from '../../src/storage/restore';
import { useAuthStore } from '../../src/store/useAuthStore';
import { useAppStore } from '../../src/store/useAppStore';
import { photoDeletionWarning, syncedPhotoDeletion } from '../../src/ui/backupSummary';
import { Button } from '../../src/ui/Button';
import { VisitGuide } from '../../src/ui/VisitGuide';
import { RegionPhotos } from '../../src/ui/RegionPhotos';
import { ScreenBackButton } from '../../src/ui/ScreenBackButton';
import { colors, space, styles } from '../../src/ui/theme';

function AttachmentRecovery({ photo }: { photo: Photo }) {
  const app = useAppStore();
  const session = useAuthStore().session;
  const owner = app.backupOwnerId;
  const [candidate, setCandidate] = useState<RestoredPhotoFile | null>(null);
  const busy = app.busy || app.backupBusy || app.photoBackupBusy || app.restoreBusy;
  useEffect(() => {
    let current = true;
    if (Platform.OS === 'web' || busy || !session?.token || sessionOwner(session) !== owner) return;
    void getRepository()
      .then(async (repo) => {
        if (!current || repo.ownerId !== owner) return;
        const file = await repo.restoration.uploadedAttachment(photo.id);
        if (
          current &&
          file &&
          file.photo.visitId === photo.visitId &&
          file.photo.createdAt === photo.createdAt &&
          resolvePhotoUri(file.uri) === photo.uri
        )
          setCandidate(file);
        else if (current) setCandidate(null);
      })
      .catch(() => {
        if (current) setCandidate(null);
      });
    return () => {
      current = false;
    };
  }, [owner, session, busy, photo.id, photo.uri, photo.visitId, photo.createdAt]);
  if (!session?.token || owner !== sessionOwner(session) || !candidate || busy) return null;
  if (app.restoreNeedsLogin)
    return (
      <Text style={styles.body}>
        백업 사본을 확인하려면 계정 설정에서 같은 계정으로 다시 로그인해 주세요.
      </Text>
    );
  const expected = { ownerId: owner, token: session.token };
  const recover = async () => {
    await app.restoreRecords(expected, candidate);
    const latest = useAppStore.getState();
    const account = useAuthStore.getState().session;
    if (
      account?.token === expected.token &&
      sessionOwner(account) === owner &&
      latest.backupOwnerId === owner &&
      latest.restoreMessage
    )
      Alert.alert('백업 사본 확인', latest.restoreMessage);
  };
  return (
    <Button
      title="백업 사본 확인하기"
      secondary
      onPress={() =>
        Alert.alert(
          '이 사진을 확인하고 복구할까요?',
          `${session.user.email}\n${session.apiUrl}\n\n이 사진이 없거나 백업 당시와 다르면 서버에서 새 사본 한 장을 받아 방문에 연결합니다. 기존 파일은 삭제하지 않습니다. 사진이 일치하면 내려받지 않습니다.`,
          [
            { text: '취소', style: 'cancel' },
            { text: '확인하고 복구', onPress: () => void recover() },
          ],
        )
      }
    />
  );
}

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
  const deletedVisits = new Set(app.restore.serverDeletedVisitIds);
  // A copy can stop opening between file checks. This does not mark the file as missing.
  const unavailable = new Set(app.restore.unavailablePhotoIds);
  const heldByVisit = new Map<string, number>();
  for (const photo of photos) {
    if (held.has(photo.id))
      heldByVisit.set(photo.visitId, (heldByVisit.get(photo.visitId) ?? 0) + 1);
    else if (deletedVisits.has(photo.visitId)) unavailable.add(photo.id);
  }
  const confirmDelete = (visit: (typeof visits)[number]) => {
    const photoIds = photos.filter((photo) => photo.visitId === visit.id).map((photo) => photo.id);
    const date = new Date(visit.confirmedAt).toLocaleString('ko-KR');
    const target = photoIds.length
      ? `방문 기록과 연결된 사진 ${photoIds.length}장을`
      : '방문 기록을';
    const message = [
      `${date}의 ${target} 여행색칠에서 삭제할까요?`,
      photoIds.length > 0 &&
        photoDeletionWarning(
          heldByVisit.get(visit.id),
          deletedVisits.has(visit.id) ? photoIds.length : 0,
        ),
      visit.source === 'gps' &&
        !deletedVisits.has(visit.id) &&
        app.backupOwnerId !== 'guest' &&
        (photoIds.length
          ? `다음 방문 백업 때 삭제 요청을 보냅니다. ${syncedPhotoDeletion}`
          : '다음 방문 백업 때 삭제 요청을 보냅니다.'),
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
        unavailablePhotoIds={unavailable}
        photoAction={(photo) => <AttachmentRecovery key={`repair:${photo.uri}`} photo={photo} />}
        header={
          <View style={{ gap: space.section, marginBottom: space.section }}>
            <ScreenBackButton />
            <Text style={styles.eyebrow}>A PIECE OF YOUR JOURNEY</Text>
            <Text style={styles.title} accessibilityRole="header">
              {region?.name ?? '지역을 찾을 수 없습니다'}
            </Text>
            {history ? (
              <View style={{ gap: space.small }}>
                <Text style={styles.text}>
                  방문 {visits.length}회 · 사진 {photos.length}장
                </Text>
                <Text style={styles.body}>
                  {visits.length === 1 ? '첫 방문' : '최근 방문'}:{' '}
                  {new Date(history.lastVisitedAt).toLocaleString('ko-KR')}
                </Text>
                {visits.length > 1 && (
                  <Text style={styles.body}>
                    첫 방문: {new Date(history.firstVisitedAt).toLocaleString('ko-KR')}
                  </Text>
                )}
                {photos.length === 0 && (
                  <Text style={styles.body}>
                    {Platform.OS === 'web'
                      ? '휴대폰 앱에서 사진을 붙일 수 있어요.'
                      : '아직 사진이 없어요. 사진을 붙이면 가장 최근 방문에 연결돼요.'}
                  </Text>
                )}
              </View>
            ) : (
              <Text style={styles.body}>아직 방문 기록이 없어요</Text>
            )}
            {region && visits.length === 0 && (
              <View style={styles.card}>
                <VisitGuide context="region" />
              </View>
            )}
            {visits.length > 0 && deletedVisits.has(visits[0].id) && (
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
                {deletedVisits.has(visit.id) && (
                  <Text style={{ color: colors.amber }}>
                    서버에서 삭제된 방문입니다. 이 방문의 사진은 서버에서 다시 받을 수 없습니다.
                    {heldByVisit.has(visit.id) &&
                      ` 아직 백업하지 못한 사진 ${heldByVisit.get(visit.id)}장이 있습니다.`}
                  </Text>
                )}
                <Button
                  title="이 방문 삭제"
                  accessibilityLabel={`이 방문 삭제, ${region?.name ?? '방문 지역'}, ${new Date(visit.confirmedAt).toLocaleString('ko-KR')}`}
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
