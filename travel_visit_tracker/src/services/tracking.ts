import { UserFacingError } from '../domain/userFacingError';
import * as Location from 'expo-location';
import { AppState, PermissionsAndroid, Platform, type AppStateStatus } from 'react-native';
import { getRepository } from '../storage/database';
import type { Repository } from '../storage/repository';
import { LOCATION_TASK } from './locationTask';
import { saveObservations } from './observations';

let foregroundSubscription: Location.LocationSubscription | null = null;
let foregroundGeneration = 0;
let mode: 'off' | 'paused' | 'foreground' | 'background' = 'off';
let transitioning: Promise<unknown> = Promise.resolve();
const options: Location.LocationTaskOptions = {
  accuracy: Location.Accuracy.High,
  timeInterval: 15_000,
  distanceInterval: 0,
  pausesUpdatesAutomatically: false,
  activityType: Location.ActivityType.Other,
  showsBackgroundLocationIndicator: true,
  foregroundService: {
    notificationTitle: '여행 색칠 기록 중',
    notificationBody: '5분 이상 머문 지역을 지도에 기록합니다.',
    killServiceOnDestroy: true,
  },
};

function exclusive<T>(action: () => Promise<T>): Promise<T> {
  const next = transitioning.then(action);
  transitioning = next.catch(() => undefined);
  return next;
}
async function stopCollectors() {
  foregroundGeneration++;
  mode = 'off';
  foregroundSubscription?.remove();
  foregroundSubscription = null;
  if (Platform.OS !== 'web' && (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK)))
    await Location.stopLocationUpdatesAsync(LOCATION_TASK);
  await (await getRepository()).setCollectorMode('off');
}
const stopPendingMessage =
  '기록 저장을 중단했지만 휴대폰의 위치 수집 종료를 확인하지 못했습니다. 종료를 다시 시도해 주세요.';

async function finishStop(repository: Repository) {
  try {
    await stopCollectors();
    return true;
  } catch {
    await repository.setStatus('stop-pending', stopPendingMessage);
    return false;
  }
}

async function disableRecording(repository: Repository, reason?: string) {
  // Close the SQLite gate before awaiting the OS. A final batch can arrive during shutdown.
  foregroundGeneration++;
  try {
    if (reason) await repository.interruptRecording(reason);
    else await repository.setRecording(false);
  } catch (error) {
    await stopCollectors();
    throw error;
  }
  return finishStop(repository);
}

async function stopIfUnavailable(repository: Repository) {
  const servicesEnabled = await Location.hasServicesEnabledAsync();
  if (servicesEnabled && (await Location.getForegroundPermissionsAsync()).status === 'granted')
    return false;
  await disableRecording(
    repository,
    servicesEnabled
      ? '위치 권한이 없어 기록을 중단했습니다. 권한을 허용한 뒤 기록을 다시 시작해 주세요.'
      : '위치 서비스가 꺼져 기록을 중단했습니다. 위치를 켠 뒤 기록을 다시 시작해 주세요.',
  );
  return true;
}

async function pauseForeground() {
  foregroundSubscription?.remove();
  foregroundSubscription = null;
  mode = 'paused';
  const repository = await getRepository();
  await repository.setCollectorMode('off');
  await repository.interruptCandidate('앱이 화면 밖으로 나가 위치 기록이 일시 중단됐습니다.');
}

async function attachCollector(background: boolean) {
  if (background) {
    foregroundGeneration++;
    foregroundSubscription?.remove();
    foregroundSubscription = null;
    const running = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK);
    const repository = await getRepository();
    // A task can deliver its first batch before the native start promise resolves.
    await repository.prepareBackgroundCollector(running);
    if (!running) {
      try {
        await Location.startLocationUpdatesAsync(LOCATION_TASK, options);
      } catch (error) {
        await repository.setCollectorMode('off');
        throw error;
      }
    }
    mode = 'background';
  } else {
    if (foregroundSubscription) return;
    const generation = ++foregroundGeneration;
    await (await getRepository()).prepareForegroundCollector();
    if (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK))
      await Location.stopLocationUpdatesAsync(LOCATION_TASK);
    // The app may have left before this generation existed, e.g. during a permission prompt.
    if (generation !== foregroundGeneration || AppState.currentState !== 'active')
      return pauseForeground();
    // A brief inactive overlay can keep an existing watch, but a background transition cannot.
    const isCurrentCollector = () =>
      generation === foregroundGeneration && AppState.currentState !== 'background';
    // Android can receive GPS fixes while airplane mode disables the network provider.
    const watchOptions =
      Platform.OS === 'android' ? { ...options, mayShowUserSettingsDialog: false } : options;
    // The first callback can contain a cached fix from before recording began.
    const watchStartedAt = Date.now();
    foregroundSubscription = await Location.watchPositionAsync(watchOptions, (location) => {
      if (!isCurrentCollector() || location.timestamp < watchStartedAt) return;
      void saveObservations(
        [
          {
            latitude: location.coords.latitude,
            longitude: location.coords.longitude,
            accuracy: location.coords.accuracy ?? Infinity,
            timestamp: location.timestamp,
          },
        ],
        isCurrentCollector,
      )
        .catch(async () => {
          if (!isCurrentCollector()) return;
          await (
            await getRepository()
          ).interruptCandidate(
            '위치 저장에 실패했습니다. 앱을 다시 열어 확인해 주세요.',
            Date.now(),
            isCurrentCollector,
          );
        })
        .catch(() => undefined);
    });
    mode = 'foreground';
  }
  await (await getRepository()).setCollectorMode(mode);
}
export function startTracking(background: boolean) {
  return exclusive(async () => {
    if (Platform.OS === 'web')
      throw new UserFacingError(
        '자동 방문 기록은 iPhone 또는 Android 개발 빌드에서 사용할 수 있습니다.',
      );
    if (!(await Location.hasServicesEnabledAsync()))
      throw new UserFacingError('휴대폰의 위치 서비스를 켜 주세요.');
    const foreground = await Location.requestForegroundPermissionsAsync();
    if (foreground.status !== 'granted')
      throw new UserFacingError(
        foreground.canAskAgain === false
          ? '‘휴대폰 권한 설정 열기’에서 위치 접근을 허용한 뒤 기록 방식을 다시 선택해 주세요.'
          : '방문 기록을 켜려면 위치 접근이 필요합니다. 기록 방식을 다시 선택하고 위치 접근을 허용해 주세요.',
      );
    if (background) {
      const permission = await Location.requestBackgroundPermissionsAsync();
      if (permission.status !== 'granted')
        throw new UserFacingError(
          '화면 잠금 기록에는 항상 허용 권한이 필요합니다. 설정에서 변경하거나 화면을 켠 동안 기록을 사용해 주세요.',
        );
      if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
        const notification = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
        if (!(await PermissionsAndroid.check(notification)))
          await PermissionsAndroid.request(notification);
        // Denial hides the drawer notification; it must not disable location recording.
      }
    }
    const repository = await getRepository();
    await stopCollectors();
    await repository.setRecording(true, background ? 'background' : 'foreground');
    try {
      await repository.setStatus(
        'waiting',
        background
          ? '화면 잠금 기록이 켜졌습니다. 위치를 기다립니다.'
          : '앱을 화면에 연 동안 기록합니다.',
      );
      await attachCollector(background);
    } catch (error) {
      await disableRecording(
        repository,
        '위치 수집을 시작하지 못했습니다. 기록 방식을 다시 선택해 주세요.',
      );
      throw error;
    }
  });
}
export function stopTracking() {
  return exclusive(async () => {
    if (!(await disableRecording(await getRepository())))
      throw new UserFacingError(stopPendingMessage);
  });
}

// Returning to the app must not trigger a new OS permission prompt.
async function restoreCollector(
  repository: Repository,
  target: 'foreground' | 'background' | 'fallback',
) {
  const useBackground = target === 'background';
  try {
    await attachCollector(useBackground);
  } catch {
    await disableRecording(
      repository,
      '위치 수집을 다시 시작하지 못했습니다. 위치 설정을 확인하고 기록 방식을 다시 선택해 주세요.',
    );
    return;
  }
  if (mode === 'foreground' && !(await repository.snapshot(__DEV__)).candidate)
    await repository.setStatus(
      'waiting',
      target === 'fallback'
        ? '화면 잠금 권한이 없어 앱을 화면에 연 동안만 기록합니다.'
        : '앱을 화면에 연 동안 기록합니다.',
    );
}

async function restoreRequestedMode(
  repository: Repository,
  requested: 'foreground' | 'background',
) {
  const fallback =
    requested === 'background' &&
    (await Location.getBackgroundPermissionsAsync()).status !== 'granted';
  await restoreCollector(repository, fallback ? 'fallback' : requested);
}

export function reconcileTracking() {
  return exclusive(async () => {
    if (Platform.OS === 'web') return;
    const repository = await getRepository(),
      snapshot = await repository.snapshot(__DEV__);
    if (!snapshot.recording) {
      if ((await finishStop(repository)) && snapshot.status === 'stop-pending')
        await repository.setStatus(
          'off',
          '위치 수집이 종료됐습니다. 원할 때 기록을 다시 켜 주세요.',
        );
      return;
    }
    if (await stopIfUnavailable(repository)) return;
    await repository.expireCandidate();
    await restoreRequestedMode(repository, snapshot.recordingMode);
  });
}
export function checkTrackingHealth() {
  return exclusive(async () => {
    if (Platform.OS === 'web') return;
    const repository = await getRepository();
    const snapshot = await repository.snapshot(__DEV__);
    if (!snapshot.recording) return;

    if (await stopIfUnavailable(repository)) return;
    // An active event during account initialization is ignored until the app is ready.
    if (mode === 'paused' && AppState.currentState === 'active')
      return restoreRequestedMode(repository, snapshot.recordingMode);
    if (snapshot.recordingMode === 'background' && mode === 'background') {
      if ((await Location.getBackgroundPermissionsAsync()).status !== 'granted') {
        await restoreCollector(repository, 'fallback');
      } else if ((await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK)) === false) {
        // The OS can unregister the task while permissions and location services stay on.
        await disableRecording(
          repository,
          '화면 잠금 기록이 중단됐습니다. 기록 방식을 다시 선택해 주세요.',
        );
        return;
      }
    }
    await repository.expireCandidate();
  });
}
export function onAppBackground() {
  // Invalidate queued callbacks immediately, including a watcher still starting.
  foregroundGeneration++;
  return exclusive(async () => {
    if (mode === 'foreground') await pauseForeground();
  });
}

export function onAppStateChange(state: AppStateStatus): Promise<void> {
  if (state === 'active') return reconcileTracking();
  if (state === 'background') return onAppBackground();
  // iOS inactive includes brief overlays; continuity still requires fresh samples.
  return Promise.resolve();
}
