import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Linking, Platform, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAppStore } from '../../src/store/useAppStore';
import { regionPack } from '../../src/data/regions';
import { dwellPolicy } from '../../src/domain/dwell';
import type { TrackingDiagnostics } from '../../src/domain/types';
import { BackgroundMapStatus } from '../../src/ui/BackgroundMapStatus';
import { Button } from '../../src/ui/Button';
import { colors, styles } from '../../src/ui/theme';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useAuthStore } from '../../src/store/useAuthStore';
import {
  backupActivity,
  backupSummary,
  photoDeletionWarning,
  previousTransferMessage,
  restoreEntry,
  syncedPhotoDeletion,
} from '../../src/ui/backupSummary';
import { locationReception, recordingStatus } from '../../src/ui/recordingStatus';

const modeLabels: Record<TrackingDiagnostics['collectorMode'], string> = {
  off: '수집 중단 / 대기',
  foreground: '앱을 화면에 연 동안',
  background: '화면 잠금 중에도',
};
const formatTime = (at: number | null) =>
  at === null ? '아직 없음' : new Date(at).toLocaleString('ko-KR');
const formatSeconds = (milliseconds: number | null) =>
  milliseconds === null ? '아직 없음' : `${(milliseconds / 1000).toFixed(1)}초`;

export default function SettingsScreen() {
  const app = useAppStore();
  const recording = recordingStatus(app);
  const auth = useAuthStore();
  const summary = backupSummary(auth.session, app.backupOwnerId, app.backup);
  const activity = backupActivity(app);
  const restore = restoreEntry(auth.session, app);
  const [showPrivacy, setShowPrivacy] = useState(false);
  const scroll = useRef<ScrollView>(null);
  const title = useRef<Text>(null);
  const { intent } = useLocalSearchParams<{ intent?: string }>();
  useFocusEffect(
    useCallback(() => {
      // Only a recording shortcut should move an already mounted settings tab.
      if (intent !== 'recording') return;
      const frame = requestAnimationFrame(() => {
        scroll.current?.scrollTo({ y: 0, animated: false });
        if (Platform.OS !== 'web' && title.current) {
          AccessibilityInfo.sendAccessibilityEvent(title.current, 'focus');
        }
        router.setParams({ intent: undefined });
      });
      return () => cancelAnimationFrame(frame);
    }, [intent]),
  );
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 4_000);
    return () => clearInterval(timer);
  }, []);
  const diagnostics = app.diagnostics;
  const latestGpsVisit = app.visits.find((visit) => visit.source === 'gps');
  const reception = locationReception(app, now);
  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      <ScrollView ref={scroll} contentContainerStyle={styles.content}>
        <Text style={styles.eyebrow}>YOUR JOURNEY, YOUR CONTROL</Text>
        <Text ref={title} accessible accessibilityRole="header" style={styles.title}>
          기록 설정
        </Text>
        <View style={styles.card}>
          <Text style={styles.heading} accessibilityRole="header">
            {recording.interrupted || recording.stopPending ? recording.heading : '자동 방문 기록'}
          </Text>
          {Platform.OS !== 'web' && !recording.stopPending && !recording.interrupted && (
            <Text style={[styles.chip, styles.chipText]}>
              {app.recording
                ? `기록 중 · ${modeLabels[recording.foregroundOnly ? 'foreground' : app.recordingMode]}`
                : '기록 꺼짐 · 아래에서 방식을 선택하면 시작해요'}
            </Text>
          )}
          {!recording.stopPending && (
            <Text style={styles.body}>
              같은 지역에서 5분 동안 위치가 확인되면 지도가 색칠됩니다. 위치가 끊기면 시간을 다시
              세지만 이미 저장한 방문은 그대로 남습니다.
            </Text>
          )}
          {recording.waitingMessage ? (
            <Text style={styles.body} accessibilityLiveRegion="polite">
              {recording.waitingMessage} {recording.waitingHint}
            </Text>
          ) : (
            !!app.message && (
              <Text style={recording.stopPending ? styles.error : styles.body}>{app.message}</Text>
            )
          )}
          {recording.interrupted && (
            <Text style={styles.body}>
              이전 방식 · {modeLabels[app.recordingMode]}
              {'\n'}원하는 방식을 선택하면 새 위치부터 시간을 셉니다.
            </Text>
          )}
          {recording.foregroundOnly && (
            <Text style={styles.body}>
              지금은 앱을 화면에 연 동안만 기록합니다. 잠금 중에도 기록하려면 휴대폰 권한 설정에서
              위치를 항상 허용해 주세요.
            </Text>
          )}
          {Platform.OS === 'web' ? (
            <Text style={styles.body}>
              브라우저에서는 지도와 기록 화면을 미리 볼 수 있습니다. 자동 방문과 사진은 휴대폰
              앱에서 확인해 주세요.
            </Text>
          ) : (
            <>
              {recording.stopPending ? (
                <Button
                  title="위치 수집 종료 재시도"
                  disabled={app.busy}
                  onPress={() => void app.tracking(false)}
                />
              ) : app.recording ? (
                <>
                  <Button title="내 지도에서 확인" onPress={() => router.navigate('/')} />
                  <Button
                    title="자동 기록 끄기"
                    secondary
                    disabled={app.busy}
                    onPress={() => {
                      void app.tracking(false);
                    }}
                  />
                </>
              ) : (
                <>
                  {summary.kind === 'guest' && (
                    <Text style={styles.body}>
                      로그인 없이 시작할 수 있어요. 방문은 이 기기에 저장돼요.
                    </Text>
                  )}
                  <Text style={styles.text} accessibilityRole="header">
                    이 앱을 보고 있을 때만
                  </Text>
                  <Text style={styles.body}>
                    위치 접근을 ‘앱을 사용하는 동안’으로 허용해 주세요. 다른 앱으로 옮기거나 화면을
                    잠그면 기록이 잠시 멈춰요.
                  </Text>
                  <Button
                    title="화면을 켠 동안 기록"
                    accessibilityLabel="화면을 켠 동안 기록, 이 앱을 보고 있을 때만 위치 사용"
                    disabled={app.busy}
                    onPress={() => {
                      void app.tracking(true, false);
                    }}
                  />
                  <Text style={styles.text} accessibilityRole="header">
                    다른 앱을 쓰거나 화면을 잠가도
                  </Text>
                  <Text style={styles.body}>
                    위치 접근을 ‘항상’으로 허용해야 해요. 앱을 강제 종료하면 수집이 중단될 수
                    있어요.
                    {Platform.OS === 'android' && ' 알림을 허용하면 기록 알림이 표시돼요.'}
                  </Text>
                  <Button
                    title="화면 잠금 중에도 기록"
                    accessibilityLabel="화면 잠금 중에도 기록, 위치 항상 허용 필요"
                    secondary
                    disabled={app.busy}
                    onPress={() => {
                      void app.tracking(true, true);
                    }}
                  />
                </>
              )}
              <Button
                title="휴대폰 권한 설정 열기"
                secondary
                onPress={() => {
                  void Linking.openSettings();
                }}
              />
            </>
          )}
        </View>
        <View style={styles.card}>
          <Text style={styles.heading}>내 기록과 백업</Text>
          {summary.kind === 'loading' && (
            <Text style={styles.body}>현재 계정의 기록을 확인하고 있습니다.</Text>
          )}
          {summary.kind === 'guest' && (
            <Text style={styles.body}>
              방문과 사진이 이 기기에만 저장됩니다. 앱을 삭제하기 전에 로그인하고 게스트 기록을
              가져온 뒤 방문과 사진을 각각 백업해 주세요.
            </Text>
          )}
          {summary.kind === 'account' && auth.session && (
            <>
              <Text style={styles.body}>{auth.session.user.username} 계정</Text>
              <Text style={styles.body}>
                방문 변경 {summary.pendingVisits}건 · 사진 {summary.pendingPhotos}장 전송 대기
                {'\n'}마지막 방문 백업 · {formatTime(summary.lastSuccessAt)}
              </Text>
              <Text style={styles.body}>
                자동 방문 백업 {summary.automatic ? '켜짐' : '꺼짐'}. 사진은 직접 확인한 뒤에만
                보냅니다.
              </Text>
              {summary.notice && <Text style={styles.error}>{summary.notice}</Text>}
              {restore && (
                <View style={{ gap: 8 }}>
                  <Text style={styles.text} accessibilityRole="header">
                    기록 복원
                  </Text>
                  <Text style={styles.body} accessibilityLiveRegion="polite">
                    {restore.message}
                  </Text>
                  <Button
                    title={restore.action}
                    secondary
                    disabled={app.busy}
                    onPress={() =>
                      router.push({ pathname: '/account', params: { intent: 'restore' } })
                    }
                  />
                </View>
              )}
              {app.restore.heldPhotoIds.length > 0 && (
                <Text style={{ color: colors.amber }}>
                  서버에서 삭제된 방문의 사진 {app.restore.heldPhotoIds.length}장은 이 기기에 남아
                  있습니다. ‘계정과 백업 관리’에서 확인하세요.
                </Text>
              )}
              {activity === 'previous' && (
                <Text style={styles.body} accessibilityLiveRegion="polite">
                  {previousTransferMessage}
                </Text>
              )}
              {!summary.notice && (activity === 'visit' || app.backupMessage) && (
                <Text style={styles.body} accessibilityLiveRegion="polite">
                  {activity === 'visit' ? '방문 백업을 확인하고 있습니다.' : app.backupMessage}
                </Text>
              )}
              {activity !== 'visit' && summary.nextCheckAt !== null && (
                <Text style={styles.body}>다음 백업 확인 · {formatTime(summary.nextCheckAt)}</Text>
              )}
              {summary.canRetry && Platform.OS !== 'web' && (
                <>
                  <Text style={styles.body}>보낼 서버 · {auth.session.apiUrl}</Text>
                  <Button
                    title="방문 백업 다시 시도"
                    disabled={app.busy || activity !== null}
                    onPress={() => {
                      if (auth.session)
                        void app.backupVisits(true, {
                          ownerId: app.backupOwnerId,
                          token: auth.session.token,
                        });
                    }}
                  />
                </>
              )}
            </>
          )}
          <Button
            title={summary.kind === 'account' ? '계정과 백업 관리' : '로그인과 계정 설정'}
            secondary
            disabled={app.busy || summary.kind === 'loading'}
            onPress={() => router.push('/account')}
          />
          <Button
            title={showPrivacy ? '개인정보 안내 접기' : '위치·사진 저장과 삭제 안내'}
            secondary
            expanded={showPrivacy}
            onPress={() => setShowPrivacy((visible) => !visible)}
          />
          {showPrivacy && (
            <>
              <Text accessibilityRole="header" style={styles.heading}>
                위치와 방문
              </Text>
              <Text style={styles.body}>
                위치는 기기에서 방문 지역과 체류 시간을 확인하는 데 씁니다. 방문한 지역과 시각, 최근
                위치 수신 시각과 오차를 저장합니다. 이동 경로 전체를 저장하거나 방문 백업으로 보내지
                않습니다.
              </Text>
              <Text accessibilityRole="header" style={styles.heading}>
                사진과 백업
              </Text>
              <Text style={styles.body}>
                고른 사진의 사본을 앱에 보관합니다. 자동 방문 백업을 켜도 사진은 직접 전송을 확인할
                때만 보냅니다. 사본에 촬영 위치와 시각이 남아 있으면 함께 전송됩니다.
              </Text>
              <Text accessibilityRole="header" style={styles.heading}>
                방문을 지우려면
              </Text>
              <Text style={styles.body}>
                기록 탭에서 지역을 열고 ‘이 방문 삭제’를 누르면 해당 방문과 연결된 사진이 앱에서
                사라집니다. {photoDeletionWarning()}
              </Text>
              <Text style={styles.body}>
                계정의 방문 삭제 요청은 다음 방문 백업 때 전송됩니다. {syncedPhotoDeletion}
              </Text>
            </>
          )}
        </View>
        {Platform.OS === 'android' && (
          <View style={styles.card}>
            <Text style={styles.heading}>잠금 중 기록과 배터리 설정</Text>
            <Text style={styles.body}>
              절전 모드나 앱 배터리 제한 때문에 위치가 늦게 들어올 수 있습니다. 2분 넘게 위치가
              끊기면 체류 확인을 다시 시작하며, 이미 저장한 방문과 사진은 남아 있습니다.
            </Text>
            <Text style={styles.body}>
              잠금 중 기록이 멈춘다면 휴대폰 설정에서 이 앱의 위치 권한과 배터리 제한을 확인해
              주세요.
            </Text>
            <Button
              title="휴대폰 앱 설정 열기"
              secondary
              onPress={() => {
                void Linking.openSettings();
              }}
            />
          </View>
        )}
        <View style={styles.card}>
          <Text style={styles.heading}>지금 기록 상태</Text>
          <Text style={styles.body}>{reception}</Text>
          <Text style={styles.body}>선택한 방식: {modeLabels[app.recordingMode]}</Text>
          <Text style={styles.body}>
            현재 동작 ·{' '}
            {recording.stopPending ? '종료 확인 필요' : modeLabels[diagnostics.collectorMode]}
          </Text>
          <Text style={styles.body}>마지막 위치 시각: {formatTime(diagnostics.lastSampleAt)}</Text>
          <Text style={styles.body}>
            위치 오차:{' '}
            {diagnostics.accuracyM === null
              ? '확인할 수 없음'
              : `약 ${Math.round(diagnostics.accuracyM)}m`}
            {' · '}
            {dwellPolicy.maxAccuracyM}m 이하에서 체류를 확인합니다
          </Text>
          <Text style={styles.body}>
            관측 간격: {formatSeconds(diagnostics.gapMs)} · 수신 지연:{' '}
            {formatSeconds(diagnostics.delayMs)}
          </Text>
          <Text style={styles.body}>
            마지막 체류 재시작:{' '}
            {diagnostics.lastResetReason
              ? `${formatTime(diagnostics.lastResetAt)}\n${diagnostics.lastResetReason}`
              : '아직 없음'}
          </Text>
          <Text style={styles.body}>
            마지막 GPS 방문 저장: {formatTime(latestGpsVisit?.confirmedAt ?? null)}
          </Text>
          <Text style={styles.body}>
            체류 확인을 다시 시작해도 이미 저장한 방문은 남아 있습니다. 이 안내에는 위치 좌표를
            기록하지 않습니다.
          </Text>
        </View>
        <View style={styles.card}>
          <Text style={styles.heading}>지도 자료</Text>
          <Text style={styles.body}>
            {regionPack.attribution}
            {'\n'}
            {regionPack.year}년 기준 개발용 팩 · 실제 도형 {regionPack.count}개{'\n'}최신 행정구역
            개편을 반영한 출시용 데이터는 준비 중입니다. 배경 도로 지도는 아직 제공하지 않습니다.
          </Text>
          <Button
            title="데이터 출처"
            secondary
            onPress={() => {
              void Linking.openURL('https://www.geoboundaries.org/');
            }}
          />
        </View>
        <BackgroundMapStatus />
      </ScrollView>
    </SafeAreaView>
  );
}
