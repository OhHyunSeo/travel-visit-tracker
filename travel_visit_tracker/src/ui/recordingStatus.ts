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
  return { stopPending, interrupted, foregroundOnly, heading, action };
}
