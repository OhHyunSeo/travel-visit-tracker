import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { Alert, Text, View } from 'react-native';
import {
  canDiscardUnboundInstalledBackgroundMapReplacement,
  canPrepareInstalledBackgroundMapPack,
  canRemoveInstalledBackgroundMapPack,
  canStartInstalledBackgroundMapPack,
  canStopInstalledBackgroundMapPack,
  discardUnboundInstalledBackgroundMapReplacement,
  installableReviewedBackgroundMapRegions,
  prepareInstalledBackgroundMapPack,
  prepareReviewedInstalledBackgroundMap,
  recoverInstalledBackgroundMapOperation,
  removeInstalledBackgroundMapPack,
  removePreviousInstalledBackgroundMapPack,
  startInstalledBackgroundMapPack,
  stageReviewedInstalledBackgroundMapReplacement,
  stopInstalledBackgroundMapPack,
} from '../services/backgroundMapRecovery.native';
import { Button } from './Button';
import { styles } from './theme';

type MapStatus =
  | Awaited<ReturnType<typeof recoverInstalledBackgroundMapOperation>>
  | { kind: 'checking' }
  | { kind: 'error' };

type PackAction =
  | { kind: 'prepare' | 'start'; replacement: boolean }
  | { kind: 'reviewed-region'; range: Parameters<typeof prepareReviewedInstalledBackgroundMap>[0] }
  | { kind: 'reviewed-update' }
  | { kind: 'discard'; operationId: string }
  | { kind: 'remove'; packId: string; replacement: boolean }
  | { kind: 'remove-previous'; packId: string }
  | { kind: 'stop'; packId: string };

const actionMessages = {
  'reviewed-region': {
    unavailable: '이 지역의 지도 준비를 시작할 수 없습니다. 저장 상태를 다시 확인해 주세요.',
    failed: '지도 준비 자료를 확인하지 못했습니다.',
  },
  'reviewed-update': {
    unavailable: '새 지도 버전을 준비할 수 없습니다. 저장 상태를 다시 확인해 주세요.',
    failed: '새 버전의 지도 준비 자료를 확인하지 못했습니다.',
  },
  discard: {
    unavailable: '지금은 새 버전 준비를 취소할 수 없습니다. 저장 상태를 다시 확인해 주세요.',
    failed: '새 버전 준비 취소를 확인하지 못했습니다. 저장 상태를 다시 확인해 주세요.',
  },
  prepare: {
    unavailable: '지금은 지도 팩을 준비할 수 없습니다. 잠시 뒤 다시 시도해 주세요.',
    failed: '지도 팩을 준비하지 못했습니다. 저장 상태를 다시 확인해 주세요.',
  },
  start: {
    unavailable: '지금은 지도 다운로드를 시작할 수 없습니다. 잠시 뒤 다시 시도해 주세요.',
    failed: '지도 다운로드를 시작하지 못했습니다. 저장 상태를 다시 확인해 주세요.',
  },
  stop: {
    unavailable: '지금은 지도 다운로드를 중지할 수 없습니다. 저장 상태를 다시 확인해 주세요.',
    failed: '지도 다운로드 중지 결과를 확인하지 못했습니다. 저장 상태를 다시 확인해 주세요.',
  },
  remove: {
    unavailable: '지금은 저장한 지도를 삭제할 수 없습니다. 저장 상태를 다시 확인해 주세요.',
    failed: '지도 삭제가 끝났는지 확인하지 못했습니다. 저장 상태를 다시 확인해 주세요.',
  },
  'remove-previous': {
    unavailable: '지금은 이전 지도 버전을 삭제할 수 없습니다. 저장 상태를 다시 확인해 주세요.',
    failed: '이전 지도 삭제가 끝났는지 확인하지 못했습니다. 저장 상태를 다시 확인해 주세요.',
  },
};

export function backgroundMapStatusMessage(status: MapStatus): string {
  switch (status.kind) {
    case 'checking':
      return '이 기기에 저장된 지도를 확인하고 있습니다.';
    case 'idle':
      return '이 기기에 저장한 배경 지도가 없습니다.';
    case 'awaiting-pack':
      return '지도 저장 준비가 끝났습니다. 아직 저장된 지도는 없습니다.';
    case 'missing-pack':
      return '저장 기록은 있지만 이 기기에서 해당 지도를 찾을 수 없습니다.';
    case 'conflict':
      return '저장 기록과 지도 정보가 일치하지 않습니다.';
    case 'incomplete':
      if (status.storageFull)
        return '저장 공간이 부족해 다운로드를 중지했습니다. 공간을 확보한 뒤 이어받을 수 있습니다.';
      return status.downloading
        ? '배경 지도를 저장하고 있습니다.'
        : '배경 지도 저장이 아직 완료되지 않았습니다.';
    case 'complete':
      return '배경 지도 저장이 완료됐습니다.';
    case 'error':
      return '저장 상태를 확인할 수 없습니다. 다시 확인해 주세요.';
  }
}

const checkTimeoutMs = 10_000;

// Repeated polling returns fresh objects even when the SDK has persisted nothing new.
export function downloadProgressKey(status: MapStatus) {
  if (status.kind !== 'incomplete' || !status.downloading || status.storageFull) return null;
  return JSON.stringify([status.packId, status.completedResourceCount, status.completedTileCount]);
}

export function checkBackgroundMapStatus(update: (status: MapStatus) => void, showChecking = true) {
  let accepting = true;
  const stop = () => {
    accepting = false;
    clearTimeout(timeout);
  };
  const finish = (status: MapStatus) => {
    if (!accepting) return;
    stop();
    update(status);
  };
  const timeout = setTimeout(() => finish({ kind: 'error' }), checkTimeoutMs);
  if (showChecking) update({ kind: 'checking' });
  void recoverInstalledBackgroundMapOperation(true).then(finish, () => finish({ kind: 'error' }));
  return stop;
}

function DownloadNotice({ active, notice }: { active: boolean; notice: string | null }) {
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setDelayed(true), 30_000);
    return () => clearTimeout(timer);
  }, [active]);
  if (!delayed && !notice) return null;
  return (
    <Text style={styles.body} accessibilityLiveRegion="polite" testID={delayed ? 'map-download-delayed' : undefined}>
      {delayed
        ? '30초 동안 새로 저장된 지도 자료가 없습니다. 연결과 저장 공간을 확인해 주세요. 계속 진행되지 않으면 다운로드를 중지한 뒤 다시 시작할 수 있습니다.'
        : notice}
    </Text>
  );
}

export function BackgroundMapStatus() {
  const [status, setStatus] = useState<MapStatus>({ kind: 'checking' });
  const [working, setWorking] = useState<PackAction['kind'] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stopCheck = useRef<(() => void) | null>(null);
  const focused = useRef(false);
  const pendingAction = useRef<PackAction['kind'] | null>(null);
  const candidate = 'replacement' in status ? status.replacement : undefined;
  const unboundOperationId = candidate?.unboundOperationId;
  const previous = 'retired' in status ? status.retired : undefined;
  const download = candidate ?? status;
  const progressKey = working === null && canStopInstalledBackgroundMapPack()
    ? downloadProgressKey(download)
    : null;
  const preview = 'planPreview' in download ? download.planPreview : undefined;
  const refresh = useCallback((showChecking = true) => {
    stopCheck.current?.();
    stopCheck.current = checkBackgroundMapStatus(setStatus, showChecking);
  }, []);

  useEffect(() => {
    if (download.kind !== 'incomplete' || !download.downloading || working !== null ||
        !canStopInstalledBackgroundMapPack()) return;
    const timer = setTimeout(() => {
      if (focused.current && !pendingAction.current) refresh(false);
    }, 2_000);
    return () => clearTimeout(timer);
  }, [download, working, refresh]);

  const runPackAction = useCallback(
    async (action: PackAction) => {
      if (pendingAction.current) return;
      const { kind } = action;
      const replacement = 'replacement' in action && action.replacement;
      pendingAction.current = kind;
      setWorking(kind);
      setNotice(null);
      stopCheck.current?.();
      try {
        let result;
        switch (action.kind) {
          case 'reviewed-region':
            result = await prepareReviewedInstalledBackgroundMap(action.range);
            break;
          case 'reviewed-update':
            result = await stageReviewedInstalledBackgroundMapReplacement();
            break;
          case 'discard':
            result = await discardUnboundInstalledBackgroundMapReplacement(action.operationId);
            break;
          case 'remove-previous':
            result = await removePreviousInstalledBackgroundMapPack(action.packId);
            break;
          case 'remove':
            result = await removeInstalledBackgroundMapPack(action.packId, replacement);
            break;
          case 'stop':
            result = await stopInstalledBackgroundMapPack(action.packId);
            break;
          case 'prepare':
            result = await prepareInstalledBackgroundMapPack(replacement);
            break;
          case 'start':
            result = await startInstalledBackgroundMapPack(replacement);
            break;
        }
        if (!focused.current) return;
        if (result.kind === 'prepared') {
          setNotice(kind === 'reviewed-region' || kind === 'reviewed-update'
            ? '지도 저장 범위를 선택했습니다. 이어서 지도 팩을 준비할 수 있습니다.'
            : '지도 팩을 준비했습니다. 지도 다운로드는 아직 시작되지 않았습니다.');
        } else if (result.kind === 'storage-full') {
          setNotice('지도 다운로드를 시작할 저장 공간이 부족합니다. 공간을 확보한 뒤 다시 시도해 주세요.');
        } else if (result.kind === 'stopped') {
          setNotice('다운로드를 중지했습니다. 지금까지 받은 지도 자료는 이 기기에 남아 있습니다.');
        } else if (result.kind === 'discarded') {
          setNotice('새 지도 버전 준비를 취소했습니다. 기존 지도는 계속 볼 수 있습니다.');
        } else if (result.kind === 'removed') {
          const message = kind === 'remove-previous' ? '이전 지도 버전을 지웠습니다.'
            : replacement ? '새 지도 버전의 저장 기록을 지웠습니다.'
              : '오프라인 배경 지도의 저장 기록을 지웠습니다.';
          setNotice(message);
        } else if (result.kind === 'reload-required') {
          setNotice(kind === 'discard'
            ? '새 버전의 저장 상태를 확인하려면 앱을 닫았다가 다시 열어 주세요.'
            : '지도 삭제 결과를 확인하려면 앱을 닫았다가 다시 열어 주세요.');
        } else if (kind === 'discard' && result.kind === 'conflict') {
          setNotice('새 버전의 저장 상태가 달라졌습니다. 아래 상태를 확인해 주세요.');
        } else if (kind === 'remove-previous' && result.kind === 'conflict') {
          setNotice(actionMessages[kind].failed);
        } else if (result.kind === 'unavailable' || result.kind === 'busy') {
          setNotice(actionMessages[kind].unavailable);
        }
        refresh();
      } catch {
        if (focused.current) {
          setNotice(actionMessages[kind].failed);
        }
      } finally {
        pendingAction.current = null;
        if (focused.current) setWorking(null);
      }
    },
    [refresh],
  );

  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      setNotice(null);
      setWorking(pendingAction.current);
      if (!pendingAction.current) refresh();
      return () => {
        focused.current = false;
        stopCheck.current?.();
        stopCheck.current = null;
      };
    }, [refresh]),
  );

  const removable =
    download.kind === 'complete' ||
    download.kind === 'missing-pack' ||
    (download.kind === 'incomplete' && !download.downloading);

  return (
    <View style={styles.card}>
      <Text style={styles.heading} accessibilityRole="header">
        오프라인 배경 지도
      </Text>
      <Text
        style={status.kind === 'error' ? styles.error : styles.body}
        accessibilityLiveRegion="polite"
      >
        {backgroundMapStatusMessage(status)}
      </Text>
      {candidate && (
        <View>
          <Text style={styles.heading}>새 지도 버전</Text>
          <Text style={styles.body} accessibilityLiveRegion="polite">
            {candidate.kind === 'complete'
              ? '저장한 새 지도 버전의 정보를 확인하고 있습니다.'
              : backgroundMapStatusMessage(candidate)}
          </Text>
        </View>
      )}
      {previous && (
        <View>
          <Text style={styles.heading}>이전 지도 버전</Text>
          <Text style={styles.body} accessibilityLiveRegion="polite">
            {previous.kind === 'complete'
              ? '새 지도로 전환하기 전에 쓰던 버전입니다.'
              : backgroundMapStatusMessage(previous)}
          </Text>
        </View>
      )}
      <DownloadNotice
        key={progressKey ?? 'idle'}
        active={progressKey !== null}
        notice={download.kind === 'incomplete' && download.storageFull ? null : notice}
      />
      {preview && (
        <View>
          <Text style={styles.body}>
            {preview.name} · 확대 단계 {preview.minZoom === preview.maxZoom ? preview.minZoom : `${preview.minZoom}–${preview.maxZoom}`}
          </Text>
          <Text style={styles.body}>
            예상 타일 {preview.estimatedTileCount.toLocaleString('ko-KR')}개 · 다운로드 한도 {preview.maxBodyBytes / 1_000_000}MB
          </Text>
        </View>
      )}
      {status.kind === 'idle' && (
        <ReviewedMapPicker disabled={working !== null} prepare={(range) => runPackAction({ kind: 'reviewed-region', range })} />
      )}
      {'reviewedUpdateAvailable' in status && status.reviewedUpdateAvailable && (
        <Button
          title={working === 'reviewed-update' ? '새 버전 확인 중' : '새 지도 버전 준비하기'}
          secondary
          disabled={working !== null}
          onPress={() => runPackAction({ kind: 'reviewed-update' })}
        />
      )}
      {download.kind === 'awaiting-pack' && !candidate?.removalPending && canPrepareInstalledBackgroundMapPack() && (
        <Button
          title={working === 'prepare' ? '지도 팩 준비 중' : '지도 팩 준비하기'}
          disabled={working !== null}
          onPress={() => runPackAction({ kind: 'prepare', replacement: candidate !== undefined })}
        />
      )}
      {download.kind === 'incomplete' &&
        !download.downloading &&
        !candidate?.removalPending &&
        canStartInstalledBackgroundMapPack() && (
          <Button
            title={
              working === 'start'
                ? '다운로드 시작 중'
                : download.completedResourceCount > 0
                  ? '배경 지도 이어받기'
                  : '배경 지도 다운로드 시작'
            }
            disabled={working !== null}
            onPress={() => runPackAction({ kind: 'start', replacement: candidate !== undefined })}
          />
        )}
      {download.kind === 'incomplete' &&
        download.downloading &&
        canStopInstalledBackgroundMapPack() && (
          <Button
            title={working === 'stop' ? '다운로드 중지 중' : '배경 지도 다운로드 중지'}
            disabled={working !== null}
            onPress={() => runPackAction({ kind: 'stop', packId: download.packId })}
          />
        )}
      {unboundOperationId && canDiscardUnboundInstalledBackgroundMapReplacement() && (
        <Button
          title={working === 'discard' ? '취소 중' : '새 버전 준비 취소'}
          secondary
          disabled={working !== null}
          onPress={() => Alert.alert(
            '새 지도 버전 준비를 취소할까요?',
            '새 버전 준비 기록을 지웁니다. 기존 지도는 계속 사용할 수 있습니다.',
            [
              { text: '돌아가기', style: 'cancel' },
              {
                text: '준비 취소',
                style: 'destructive',
                onPress: () => runPackAction({ kind: 'discard', operationId: unboundOperationId }),
              },
            ],
          )}
        />
      )}
      {(previous?.kind === 'complete' || previous?.kind === 'missing-pack') && canRemoveInstalledBackgroundMapPack() && (
        <Button
          title={working === 'remove-previous' ? '삭제 중' : '이전 지도 버전 삭제'}
          secondary
          disabled={working !== null}
          onPress={() => Alert.alert(
            '이전 지도 버전을 삭제할까요?',
            '현재 쓰는 지도와 방문 기록은 계속 사용할 수 있습니다.',
            [
              { text: '취소', style: 'cancel' },
              {
                text: '삭제',
                style: 'destructive',
                onPress: () => runPackAction({ kind: 'remove-previous', packId: previous.packId }),
              },
            ],
          )}
        />
      )}
      {!previous && removable && canRemoveInstalledBackgroundMapPack() && (
        <Button
          title={working === 'remove' ? '삭제 중' : candidate ? '새 지도 버전 취소' : '저장한 배경 지도 삭제'}
          secondary
          disabled={working !== null}
          onPress={() =>
            Alert.alert(
              candidate ? '새 지도 버전 받기를 취소할까요?' : '저장한 배경 지도를 삭제할까요?',
              candidate ? '받던 새 지도 버전의 자료와 저장 기록을 지웁니다.' : '이 기기에 저장한 배경 지도 팩과 저장 기록을 지웁니다.',
              [
                { text: '취소', style: 'cancel' },
                {
                  text: '삭제',
                  style: 'destructive',
                  onPress: () => runPackAction({
                    kind: 'remove', packId: download.packId, replacement: candidate !== undefined,
                  }),
                },
              ],
            )
          }
        />
      )}
      <Button
        title="저장 상태 다시 확인"
        secondary
        disabled={status.kind === 'checking' || working !== null}
        onPress={() => refresh()}
      />
    </View>
  );
}

function ReviewedMapPicker({ disabled, prepare }: {
  disabled: boolean;
  prepare: (range: Parameters<typeof prepareReviewedInstalledBackgroundMap>[0]) => void;
}) {
  const [regionId, setRegionId] = useState<string | null>(null);
  const offers = installableReviewedBackgroundMapRegions();
  if (offers.length === 0) return null;
  const offer = offers.find((region) => region.regionId === regionId);
  if (!offer) return (
    <View>
      <Text style={styles.body}>저장할 지역을 선택하세요.</Text>
      {offers.map((region) => (
        <Button key={region.regionId} title={region.name} secondary disabled={disabled} onPress={() => setRegionId(region.regionId)} />
      ))}
    </View>
  );
  return (
    <View>
      <Text style={styles.body}>{offer.name}의 확대 범위를 선택하세요.</Text>
      {Array.from({ length: offer.maxZoom - offer.minZoom + 1 }, (_, index) => {
        const maxZoom = offer.minZoom + index;
        const title = maxZoom === offer.minZoom ? `확대 단계 ${maxZoom}` : `확대 단계 ${offer.minZoom}–${maxZoom}`;
        return (
          <Button key={maxZoom} title={title} secondary disabled={disabled}
            onPress={() => prepare({ regionId: offer.regionId, minZoom: offer.minZoom, maxZoom })} />
        );
      })}
      <Button title="지역 다시 선택" secondary disabled={disabled} onPress={() => setRegionId(null)} />
    </View>
  );
}
