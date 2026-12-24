import { dwellPolicy } from '../domain/dwell';
import type { AppSnapshot } from '../domain/types';

export function recordingStatus({
  status,
  recording,
  recordingMode,
  diagnostics,
}: Pick<AppSnapshot, 'status' | 'recording' | 'recordingMode' | 'diagnostics'>) {
  const stopPending = !recording && status === 'stop-pending';
  const interrupted = !recording && status === 'uncertain';
  const foregroundOnly =
    recording && recordingMode === 'background' && diagnostics.collectorMode === 'foreground';
  const waiting = recording && status === 'waiting' && diagnostics.collectorMode !== 'off';
  const waitingMessage = !waiting
    ? null
    : diagnostics.lastSampleAt === null
      ? '첫 위치를 기다리고 있습니다.'
      : '새 위치를 기다리고 있습니다.';
  const waitingHint = !waiting
    ? null
    : diagnostics.collectorMode === 'foreground'
      ? '앱을 화면에 열어 두세요. 위치가 확인되면 5분을 세기 시작합니다.'
      : '위치가 확인되면 5분을 세기 시작합니다. 화면을 잠가도 됩니다.';
  const heading = stopPending
    ? '위치 수집 종료 확인 필요'
    : interrupted
      ? '기록이 중단됐어요'
      : recording
        ? '방문 기록 중'
        : '다음 발자국을 남겨 보세요';
  const action = stopPending
    ? '종료 재시도'
    : interrupted
      ? '다시 켜기'
      : recording
        ? '끄기'
        : '기록 켜기';
  return { stopPending, interrupted, foregroundOnly, heading, action, waitingMessage, waitingHint };
}

export function locationReception(app: AppSnapshot, now: number) {
  const { stopPending, waitingMessage } = recordingStatus(app);
  if (stopPending) return '기록 저장은 중단됐습니다. 휴대폰의 위치 수집 종료를 다시 시도해 주세요.';
  if (!app.recording) return '자동 기록이 꺼져 있습니다.';
  const { collectorMode, lastSampleAt, accuracyM } = app.diagnostics;
  if (collectorMode === 'off') return '위치 수집이 일시 중단되어 있습니다.';
  // Diagnostics keep the previous sample across a restart. It cannot start the new stay.
  if (waitingMessage) return waitingMessage;
  if (lastSampleAt === null) return '첫 위치를 기다리고 있습니다.';
  const age = now - lastSampleAt;
  if (age < -dwellPolicy.futureToleranceMs)
    return '위치 시각이 맞지 않아 휴대폰 시각을 확인해야 합니다.';
  if (age > dwellPolicy.maxGapMs) return '2분 이상 새 위치가 들어오지 않았습니다.';
  if (accuracyM === null) return '위치 정확도를 확인할 수 없습니다.';
  if (accuracyM > dwellPolicy.maxAccuracyM) return '위치 오차가 커서 체류 확인을 기다립니다.';
  return '위치를 받고 있습니다.';
}
