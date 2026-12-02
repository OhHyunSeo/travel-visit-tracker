import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { Text, View } from 'react-native';
import {
  canPrepareInstalledBackgroundMapPack,
  canStartInstalledBackgroundMapPack,
  canStopInstalledBackgroundMapPack,
  prepareInstalledBackgroundMapPack,
  recoverInstalledBackgroundMapOperation,
  startInstalledBackgroundMapPack,
  stopInstalledBackgroundMapPack,
} from '../services/backgroundMapRecovery.native';
import { Button } from './Button';
import { styles } from './theme';

type MapStatus =
  | Awaited<ReturnType<typeof recoverInstalledBackgroundMapOperation>>
  | { kind: 'checking' }
  | { kind: 'error' };

type PackAction = { kind: 'prepare' | 'start' } | { kind: 'stop'; packId: string };

const actionMessages = {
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
  void recoverInstalledBackgroundMapOperation().then(finish, () => finish({ kind: 'error' }));
  return stop;
}

export function BackgroundMapStatus() {
  const [status, setStatus] = useState<MapStatus>({ kind: 'checking' });
  const [working, setWorking] = useState<PackAction['kind'] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stopCheck = useRef<(() => void) | null>(null);
  const focused = useRef(false);
  const pendingAction = useRef<PackAction['kind'] | null>(null);
  const refresh = useCallback((showChecking = true) => {
    stopCheck.current?.();
    stopCheck.current = checkBackgroundMapStatus(setStatus, showChecking);
  }, []);

  useEffect(() => {
    if (status.kind !== 'incomplete' || !status.downloading || working !== null ||
        !canStopInstalledBackgroundMapPack()) return;
    const timer = setTimeout(() => {
      if (focused.current && !pendingAction.current) refresh(false);
    }, 2_000);
    return () => clearTimeout(timer);
  }, [status, working, refresh]);

  const runPackAction = useCallback(
    async (action: PackAction) => {
      if (pendingAction.current) return;
      const { kind } = action;
      pendingAction.current = kind;
      setWorking(kind);
      setNotice(null);
      stopCheck.current?.();
      try {
        const result = await (kind === 'stop'
          ? stopInstalledBackgroundMapPack(action.packId)
          : kind === 'prepare'
            ? prepareInstalledBackgroundMapPack()
            : startInstalledBackgroundMapPack());
        if (!focused.current) return;
        if (result.kind === 'prepared') {
          setNotice('지도 팩을 준비했습니다. 지도 다운로드는 아직 시작되지 않았습니다.');
        } else if (result.kind === 'started') {
          setNotice('배경 지도 다운로드를 시작했습니다.');
        } else if (result.kind === 'storage-full') {
          setNotice('지도 다운로드를 시작할 저장 공간이 부족합니다. 공간을 확보한 뒤 다시 시도해 주세요.');
        } else if (result.kind === 'stopped') {
          setNotice('다운로드를 중지했습니다. 지금까지 받은 지도 자료는 이 기기에 남아 있습니다.');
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
      {notice && !(status.kind === 'incomplete' && status.storageFull) && (
        <Text style={styles.body} accessibilityLiveRegion="polite">
          {notice}
        </Text>
      )}
      {status.kind === 'awaiting-pack' && canPrepareInstalledBackgroundMapPack() && (
        <Button
          title={working === 'prepare' ? '지도 팩 준비 중' : '지도 팩 준비하기'}
          disabled={working !== null}
          onPress={() => runPackAction({ kind: 'prepare' })}
        />
      )}
      {status.kind === 'incomplete' &&
        !status.downloading &&
        canStartInstalledBackgroundMapPack() && (
          <Button
            title={
              working === 'start'
                ? '다운로드 시작 중'
                : status.completedResourceCount > 0
                  ? '배경 지도 이어받기'
                  : '배경 지도 다운로드 시작'
            }
            disabled={working !== null}
            onPress={() => runPackAction({ kind: 'start' })}
          />
        )}
      {status.kind === 'incomplete' &&
        status.downloading &&
        canStopInstalledBackgroundMapPack() && (
          <Button
            title={working === 'stop' ? '다운로드 중지 중' : '배경 지도 다운로드 중지'}
            disabled={working !== null}
            onPress={() => runPackAction({ kind: 'stop', packId: status.packId })}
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
