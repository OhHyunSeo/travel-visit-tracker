import { DatabaseSync } from 'node:sqlite';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { Repository, type SqlConnection } from '../src/storage/repository';
import type { LocationObject } from 'expo-location';
import { advanceDwell } from '../src/domain/dwell';
import { locationReception, recordingStatus } from '../src/ui/recordingStatus';

const mocks = vi.hoisted(() => ({
  appState: { currentState: 'active' },
  platform: { OS: 'ios', Version: 37 },
  notifications: {
    PERMISSIONS: { POST_NOTIFICATIONS: 'android.permission.POST_NOTIFICATIONS' },
    check: vi.fn(),
    request: vi.fn(),
  },
  saveObservations: vi.fn(),
  defineTask: vi.fn(),
  location: {
    Accuracy: { High: 4 },
    ActivityType: { Other: 1 },
    hasServicesEnabledAsync: vi.fn(),
    requestForegroundPermissionsAsync: vi.fn(),
    requestBackgroundPermissionsAsync: vi.fn(),
    getForegroundPermissionsAsync: vi.fn(),
    getBackgroundPermissionsAsync: vi.fn(),
    hasStartedLocationUpdatesAsync: vi.fn(),
    startLocationUpdatesAsync: vi.fn(),
    stopLocationUpdatesAsync: vi.fn(),
    watchPositionAsync: vi.fn(),
  },
}));
vi.mock('react-native', () => ({
  AppState: mocks.appState,
  Platform: mocks.platform,
  PermissionsAndroid: mocks.notifications,
}));
vi.mock('expo-location', () => mocks.location);
vi.mock('expo-task-manager', () => ({ defineTask: mocks.defineTask }));
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock('../src/data/regions', () => ({
  findRegion: () => ({ id: 'A', feature: { geometry: {} } }),
}));
vi.mock('../src/domain/geometry', () => ({ boundaryDistance: () => 100 }));
vi.mock('../src/services/observations', () => ({ saveObservations: mocks.saveObservations }));
let repository: Repository;
vi.mock('../src/storage/database', () => ({ getRepository: async () => repository }));
let db: DatabaseSync;
let tracking: typeof import('../src/services/tracking');
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal('__DEV__', true);
  mocks.appState.currentState = 'active';
  mocks.platform.OS = 'ios';
  mocks.platform.Version = 37;
  mocks.notifications.check.mockResolvedValue(false);
  mocks.notifications.request.mockResolvedValue('granted');
  mocks.saveObservations.mockReset().mockResolvedValue(undefined);
  db = new DatabaseSync(':memory:');
  const connection: SqlConnection = {
    exec: async (sql) => {
      db.exec(sql);
    },
    run: async (sql, ...params) => ({ changes: Number(db.prepare(sql).run(...params).changes) }),
    first: async <T>(sql: string, ...params: (string | number | null)[]) =>
      (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>(sql: string, ...params: (string | number | null)[]) =>
      db.prepare(sql).all(...params) as T[],
  };
  repository = new Repository(connection);
  await repository.initialize({ id: 'pack', version: 'v1', count: 1 }, [{ id: 'A', name: 'A' }]);
  mocks.location.hasServicesEnabledAsync.mockResolvedValue(true);
  for (const name of [
    'requestForegroundPermissionsAsync',
    'requestBackgroundPermissionsAsync',
    'getForegroundPermissionsAsync',
    'getBackgroundPermissionsAsync',
  ] as const)
    mocks.location[name].mockResolvedValue({ status: 'granted' });
  mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(false);
  mocks.location.startLocationUpdatesAsync.mockResolvedValue(undefined);
  mocks.location.stopLocationUpdatesAsync.mockResolvedValue(undefined);
  mocks.location.watchPositionAsync.mockResolvedValue({ remove: vi.fn() });
  tracking = await import('../src/services/tracking');
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});
async function seedCandidate(lastObservedAt = Date.now()) {
  const candidate = {
    id: 'health-session',
    regionId: 'A',
    startedAt: lastObservedAt - 60000,
    lastObservedAt,
    confirmedAt: null,
  };
  await repository.processObservation(
    () => ({ candidate, confirmed: null, status: 'candidate', message: '체류 확인 중' }),
    () => 'unused',
  );
  return candidate;
}
describe('recording health while the app stays open', () => {
  it('describes first-fix waiting for the active collector and clears it when stopped', async () => {
    await tracking.startTracking(false);
    const first = await repository.snapshot(false);
    expect(locationReception(first, Date.now())).toContain('첫 위치');
    expect(recordingStatus(first).waitingHint).toContain('앱을 화면에 열어');
    const background = {
      ...first,
      recordingMode: 'background' as const,
      diagnostics: { ...first.diagnostics, collectorMode: 'background' as const },
    };
    expect(recordingStatus(background).waitingHint).toContain('화면을 잠가도');
    expect(recordingStatus({ ...first, recordingMode: 'background' }).waitingHint).toContain(
      '앱을 화면에 열어',
    );
    await tracking.stopTracking();
    const stopped = await repository.snapshot(false);
    expect(locationReception(stopped, Date.now())).toContain('꺼져 있습니다');
    expect(recordingStatus(stopped).waitingMessage).toBeNull();
  });
  it('does not present a previous fix as a new one when returning to the map', async () => {
    await tracking.startTracking(false);
    const now = Date.now();
    await repository.processObservation(
      () => ({
        candidate: {
          id: 'synthetic',
          startedAt: now,
          lastObservedAt: now,
          confirmedAt: null,
          regionId: 'A',
        },
        confirmed: null,
        status: 'candidate',
        message: '체류 확인 중',
      }),
      () => 'unused',
      { timestamp: now, receivedAt: now, accuracy: 5 },
    );
    expect(locationReception(await repository.snapshot(false), now)).toBe('위치를 받고 있습니다.');
    await tracking.onAppStateChange('background');
    const paused = await repository.snapshot(false);
    expect(locationReception(paused, now)).toContain('일시 중단');
    await tracking.onAppStateChange('active');
    const resumed = await repository.snapshot(false);
    expect(resumed).toMatchObject({
      status: 'waiting',
      candidate: null,
      diagnostics: { lastSampleAt: now },
    });
    expect(locationReception(resumed, now + 1000)).toContain('새 위치를 기다리고 있습니다');
    expect(locationReception(resumed, now + 180000)).toContain('새 위치를 기다리고 있습니다');
    await seedCandidate(now + 1000);
    expect(recordingStatus(await repository.snapshot(false)).waitingHint).toBeNull();
  });
  it('explains the first visit without requesting permissions on startup', async () => {
    await tracking.reconcileTracking();
    expect(await repository.snapshot(false)).toMatchObject({
      status: 'off',
      recording: false,
      message: '기록을 켜고 한 지역에 5분간 머물러 보세요.',
    });
    expect(mocks.location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.location.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.location.watchPositionAsync).not.toHaveBeenCalled();
    expect(mocks.location.startLocationUpdatesAsync).not.toHaveBeenCalled();
  });

  it('does not query or request permissions when recording is off', async () => {
    await tracking.checkTrackingHealth();
    expect(mocks.location.getForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  });
  it('preserves a healthy candidate and its progress message without replacing the watcher', async () => {
    await tracking.startTracking(false);
    const candidate = await seedCandidate();
    await tracking.checkTrackingHealth();
    const state = await repository.snapshot(false);
    expect(state.candidate).toEqual(candidate);
    expect(state.status).toBe('candidate');
    expect(state.message).toBe('체류 확인 중');
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
  });
  it.each(['service', 'permission'])(
    'stops foreground recording after %s becomes unavailable',
    async (reason) => {
      await tracking.startTracking(false);
      await seedCandidate();
      if (reason === 'service') mocks.location.hasServicesEnabledAsync.mockResolvedValue(false);
      else mocks.location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
      await tracking.checkTrackingHealth();
      const state = await repository.snapshot(false);
      expect(state.recording).toBe(false);
      expect(state.candidate).toBeNull();
      expect(state.status).toBe('uncertain');
      expect(state.diagnostics.collectorMode).toBe('off');
      expect(mocks.location.requestForegroundPermissionsAsync).toHaveBeenCalledOnce();
    },
  );
  it('clears continuity when background permission is revoked and falls back to foreground', async () => {
    await tracking.startTracking(true);
    await seedCandidate();
    mocks.location.hasStartedLocationUpdatesAsync
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    mocks.location.getBackgroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    await tracking.checkTrackingHealth();
    const state = await repository.snapshot(false);
    expect(state.recording).toBe(true);
    expect(state.recordingMode).toBe('background');
    expect(state.diagnostics.collectorMode).toBe('foreground');
    expect(state.candidate).toBeNull();
    expect(mocks.location.stopLocationUpdatesAsync).toHaveBeenCalledOnce();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
  });
  it.each(['service', 'permission'] as const)(
    'remembers why a background recording stopped on return (%s) until an explicit restart',
    async (reason) => {
      await tracking.startTracking(true);
      await seedCandidate();
      if (reason === 'service') mocks.location.hasServicesEnabledAsync.mockResolvedValue(false);
      else mocks.location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
      await tracking.onAppStateChange('active');
      const stopped = await repository.snapshot(false);
      expect(stopped).toMatchObject({
        recording: false,
        recordingMode: 'background',
        status: 'uncertain',
        candidate: null,
        diagnostics: { collectorMode: 'off', lastResetReason: stopped.message },
      });
      expect(stopped.message).toContain(reason === 'service' ? '위치 서비스' : '위치 권한');
      mocks.location.hasServicesEnabledAsync.mockResolvedValue(true);
      mocks.location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'granted' });
      await tracking.onAppStateChange('active');
      expect(await repository.snapshot(false)).toEqual(stopped);
      expect(mocks.location.startLocationUpdatesAsync).toHaveBeenCalledOnce();
      await tracking.startTracking(false);
      expect(await repository.snapshot(false)).toMatchObject({
        recording: true,
        recordingMode: 'foreground',
        candidate: null,
        status: 'waiting',
      });
    },
  );
  it('does not reuse a foreground hold when starting a new watcher after a cold launch', async () => {
    await repository.setRecording(true);
    await repository.setCollectorMode('foreground');
    await seedCandidate();
    await tracking.reconcileTracking();
    expect((await repository.snapshot(false)).candidate).toBeNull();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
  });
  it('expires an unobserved candidate even without another location callback', async () => {
    await tracking.startTracking(false);
    await seedCandidate(Date.now() - 121000);
    await tracking.checkTrackingHealth();
    const state = await repository.snapshot(false);
    expect(state.candidate).toBeNull();
    expect(state.recording).toBe(true);
    expect(state.status).toBe('uncertain');
    expect(state.visits).toHaveLength(0);
  });
  it('does not expire a newer sample saved while the health check awaits permissions', async () => {
    await tracking.startTracking(false);
    await seedCandidate(Date.now() - 121000);
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    mocks.location.getForegroundPermissionsAsync.mockImplementationOnce(async () => {
      enter();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { status: 'granted' };
    });
    const health = tracking.checkTrackingHealth();
    await entered;
    const fresh = await seedCandidate();
    release();
    await health;
    expect((await repository.snapshot(false)).candidate).toEqual(fresh);
  });
  it('preserves the progress message on ordinary foreground reconciliation', async () => {
    await tracking.startTracking(false);
    const candidate = await seedCandidate();
    await tracking.reconcileTracking();
    const state = await repository.snapshot(false);
    expect(state.candidate).toEqual(candidate);
    expect(state.message).toBe('체류 확인 중');
  });
});
describe('background task delivery across recording sessions', () => {
  const start = 1_800_000_000_000;
  let now: number;
  beforeEach(async () => {
    now = start;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const observations = await vi.importActual<typeof import('../src/services/observations')>(
      '../src/services/observations',
    );
    mocks.saveObservations.mockImplementation(observations.saveObservations);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  function deliver(...timestamps: number[]) {
    const locations = timestamps.map((timestamp) => ({
      coords: { latitude: 37, longitude: 127, accuracy: 10 },
      timestamp,
    }));
    return mocks.defineTask.mock.calls[0][1]({ data: { locations } });
  }
  it.each([true, false])(
    'only continues a four-minute hold if the native service survived (%s)',
    async (running) => {
      await tracking.startTracking(true);
      for (let i = 0; i <= 4; i++) {
        now = start + i * 60000;
        await deliver(now);
      }
      expect((await repository.snapshot(false)).candidate?.startedAt).toBe(start);
      mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(running);
      now += 60000;
      await tracking.onAppStateChange('active');
      await deliver(now);
      const result = await repository.snapshot(false);
      expect(result.visits).toHaveLength(running ? 1 : 0);
      expect(result.pending).toBe(running ? 1 : 0);
      expect(result.candidate?.startedAt).toBe(running ? start : now);
    },
  );
  it.each([true, false])(
    'checks the active background task before crediting a late fifth minute (running: %s)',
    async (running) => {
      await tracking.startTracking(true);
      for (let i = 0; i <= 4; i++) {
        now = start + i * 60000;
        await deliver(now);
      }
      mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(running);
      await tracking.checkTrackingHealth();
      now += 60000;
      await deliver(now);
      const state = await repository.snapshot(false);
      expect(state.visits).toHaveLength(running ? 1 : 0);
      expect(state.pending).toBe(running ? 1 : 0);
      expect(state.recording).toBe(running);
      if (!running) {
        expect(state.candidate).toBeNull();
        expect(state.status).toBe('uncertain');
        expect(state.message).toContain('화면 잠금');
        expect(state.diagnostics.collectorMode).toBe('off');
        await tracking.onAppStateChange('active');
        expect(mocks.location.startLocationUpdatesAsync).toHaveBeenCalledOnce();
      }
    },
  );
  it('does not treat a failed registration check as a confirmed stop', async () => {
    await tracking.startTracking(true);
    await deliver(now);
    const before = await repository.snapshot(false);
    mocks.location.hasStartedLocationUpdatesAsync.mockRejectedValueOnce(new Error('unavailable'));
    await expect(tracking.checkTrackingHealth()).rejects.toThrow('unavailable');
    expect(await repository.snapshot(false)).toEqual(before);
    expect(mocks.location.stopLocationUpdatesAsync).not.toHaveBeenCalled();
  });
  it('blocks queued samples before native shutdown even if the OS rejects stopping', async () => {
    await tracking.startTracking(true);
    await deliver(now);
    const stored = await repository.snapshot(false);
    expect(stored.candidate).not.toBeNull();
    mocks.location.hasServicesEnabledAsync.mockResolvedValue(false);
    mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(true);
    let recordingAtStop: boolean | undefined;
    mocks.location.stopLocationUpdatesAsync.mockImplementationOnce(async () => {
      recordingAtStop = (await repository.snapshot(false)).recording;
      await deliver(++now);
      throw Error('native shutdown refused');
    });
    await tracking.checkTrackingHealth();
    await deliver(++now);
    const stopped = await repository.snapshot(false);
    expect(recordingAtStop).toBe(false);
    expect(stopped.recording).toBe(false);
    expect(stopped.status).toBe('stop-pending');
    expect(stopped.candidate).toBeNull();
    expect(stopped.message).toContain('종료');
    expect(stopped.diagnostics.lastSampleAt).toBe(stored.diagnostics.lastSampleAt);
    await tracking.onAppStateChange('active');
    expect(mocks.location.stopLocationUpdatesAsync).toHaveBeenCalledTimes(2);
    expect((await repository.snapshot(false)).diagnostics.collectorMode).toBe('off');
    expect((await repository.snapshot(false)).status).toBe('off');
  });
  it('keeps a saved visit and its attached photo queued across service loss and restart', async () => {
    await tracking.startTracking(true);
    for (let i = 0; i <= 5; i++) {
      now = start + i * 60000;
      await deliver(now);
    }
    const [visit] = (await repository.snapshot(false)).visits;
    await repository.addPhoto({
      id: 'local-photo',
      visitId: visit.id,
      uri: 'visit-photos/local-photo.png',
      createdAt: now,
    });
    const before = await repository.snapshot(false);
    expect(before.pending).toBe(2);
    mocks.location.hasServicesEnabledAsync.mockResolvedValueOnce(false);
    await tracking.checkTrackingHealth();
    await deliver(++now);
    await tracking.startTracking(true);
    await deliver(start + 299000);
    expect(await repository.snapshot(false)).toMatchObject({
      candidate: null,
      visits: before.visits,
      photos: before.photos,
      pending: 2,
    });
  });
  it('closes the background gate during permission fallback even if shutdown fails twice', async () => {
    await tracking.startTracking(true);
    await deliver(now);
    mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(true);
    mocks.location.getBackgroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    mocks.location.stopLocationUpdatesAsync.mockRejectedValue(Error('native stop refused'));
    await tracking.checkTrackingHealth();
    await deliver(++now);
    expect(await repository.snapshot(false)).toMatchObject({
      candidate: null,
      recording: false,
      status: 'stop-pending',
    });
    expect(mocks.location.watchPositionAsync).not.toHaveBeenCalled();
    mocks.location.stopLocationUpdatesAsync.mockResolvedValue(undefined);
    await tracking.stopTracking();
    expect(await repository.snapshot(false)).toMatchObject({ recording: false, status: 'off' });
  });
  it('counts five minutes from the first in-session fix, including a batch during startup', async () => {
    mocks.location.startLocationUpdatesAsync.mockImplementationOnce(async () => {
      now += 500;
      await deliver(start, start - 31_032, start - 1);
    });
    await tracking.startTracking(true);
    const first = await repository.snapshot(false);
    expect(first.candidate?.startedAt).toBe(start);
    expect(first.status).toBe('candidate');
    for (const delta of [60_000, 120_000, 180_000, 240_000, 269_233, 299_999]) {
      now = start + delta;
      await deliver(now);
    }
    expect((await repository.snapshot(false)).pending).toBe(0);
    now = start + 300_000;
    await deliver(now, now);
    const result = await repository.snapshot(false);
    expect(result.visits).toMatchObject([{ startedAt: start, confirmedAt: now }]);
    expect(result.pending).toBe(1);
  });
  it('preserves delayed fixes from an ongoing service but excludes the last run after restart', async () => {
    await tracking.startTracking(true);
    mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(true);
    now += 15_000;
    await tracking.reconcileTracking();
    await deliver(start + 100);
    expect((await repository.snapshot(false)).candidate?.startedAt).toBe(start + 100);
    await tracking.stopTracking();
    mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(false);
    now += 10_000;
    await tracking.startTracking(true);
    const before = await repository.snapshot(false);
    await deliver(start + 14_000);
    expect(await repository.snapshot(false)).toEqual(before);
    await deliver(now);
    expect((await repository.snapshot(false)).candidate?.startedAt).toBe(now);
  });
  it('ignores queued background locations and errors after falling back to foreground', async () => {
    await tracking.startTracking(true);
    mocks.location.getBackgroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    await tracking.checkTrackingHealth();
    await seedCandidate();
    const before = await repository.snapshot(false);
    await deliver(now + 1);
    expect(await repository.snapshot(false)).toEqual(before);
    await mocks.defineTask.mock.calls[0][1]({ error: new Error('late service error') });
    expect(await repository.snapshot(false)).toEqual(before);
  });
  it('keeps reporting genuine task errors and ignores errors once stopped', async () => {
    await tracking.startTracking(true);
    await deliver(now);
    const fail = () => mocks.defineTask.mock.calls[0][1]({ error: new Error('service error') });
    await fail();
    expect(await repository.snapshot(false)).toMatchObject({
      candidate: null,
      status: 'uncertain',
    });
    await tracking.stopTracking();
    const stopped = await repository.snapshot(false);
    await fail();
    await deliver(now);
    expect(await repository.snapshot(false)).toEqual(stopped);
  });
  it('uses a new cutoff if the OS collector really had to start again', async () => {
    await tracking.startTracking(true);
    now += 10_000;
    await tracking.reconcileTracking();
    expect(mocks.location.startLocationUpdatesAsync).toHaveBeenCalledTimes(2);
    await deliver(start + 9_999);
    expect((await repository.snapshot(false)).candidate).toBeNull();
    await deliver(now);
    expect((await repository.snapshot(false)).candidate?.startedAt).toBe(now);
  });
});
describe('location mode and permissions', () => {
  it('keeps Android background recording available when notification permission is denied', async () => {
    mocks.platform.OS = 'android';
    mocks.notifications.request.mockResolvedValue('denied');
    await tracking.startTracking(true);
    expect(mocks.notifications.request).toHaveBeenCalledWith(
      'android.permission.POST_NOTIFICATIONS',
    );
    expect(mocks.location.startLocationUpdatesAsync).toHaveBeenCalledOnce();
    expect(mocks.location.startLocationUpdatesAsync.mock.calls[0][1]).not.toHaveProperty(
      'mayShowUserSettingsDialog',
    );
    expect((await repository.snapshot(false)).diagnostics.collectorMode).toBe('background');
  });
  it('does not prompt for Android notifications during foreground recording or restoration', async () => {
    mocks.platform.OS = 'android';
    await tracking.startTracking(false);
    await repository.setRecording(true, 'background');
    await tracking.reconcileTracking();
    expect(mocks.notifications.request).not.toHaveBeenCalled();
  });
  it('subscribes to Android foreground GPS without requiring network location settings', async () => {
    mocks.platform.OS = 'android';
    await tracking.startTracking(false);
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        accuracy: mocks.location.Accuracy.High,
        mayShowUserSettingsDialog: false,
      }),
      expect.any(Function),
    );
  });
  it('does not request a runtime notification permission on Android before API 33', async () => {
    mocks.platform.OS = 'android';
    mocks.platform.Version = 32;
    await tracking.startTracking(true);
    expect(mocks.notifications.request).not.toHaveBeenCalled();
    expect(mocks.location.startLocationUpdatesAsync).toHaveBeenCalledOnce();
  });
  it('requests foreground permission only for foreground recording', async () => {
    await tracking.startTracking(false);
    expect(mocks.location.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
    expect(mocks.location.watchPositionAsync.mock.calls[0][0]).not.toHaveProperty(
      'mayShowUserSettingsDialog',
    );
    expect((await repository.snapshot(false)).recordingMode).toBe('foreground');
  });
  it('keeps the selected foreground mode after restart even with Always permission', async () => {
    await repository.setRecording(true, 'foreground');
    await tracking.reconcileTracking();
    expect(mocks.location.startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
  });
  it.each([
    [false, '휴대폰 권한 설정 열기'],
    [true, '위치 접근이 필요합니다'],
  ] as const)(
    'explains how to recover after foreground denial (can ask again: %s)',
    async (canAskAgain, hint) => {
      mocks.location.requestForegroundPermissionsAsync.mockResolvedValueOnce({
        status: 'denied',
        canAskAgain,
      });
      await expect(tracking.startTracking(true)).rejects.toThrow(hint);
      expect(mocks.location.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
      expect(mocks.location.startLocationUpdatesAsync).not.toHaveBeenCalled();
      expect(mocks.location.watchPositionAsync).not.toHaveBeenCalled();
      expect((await repository.snapshot(false)).recording).toBe(false);
      await tracking.startTracking(false);
      expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
      expect((await repository.snapshot(false)).recordingMode).toBe('foreground');
    },
  );
  it('requests both permissions before starting background recording', async () => {
    await tracking.startTracking(true);
    expect(mocks.location.requestForegroundPermissionsAsync).toHaveBeenCalledOnce();
    expect(mocks.location.requestBackgroundPermissionsAsync).toHaveBeenCalledOnce();
    expect(mocks.location.startLocationUpdatesAsync).toHaveBeenCalledOnce();
    expect((await repository.snapshot(false)).recordingMode).toBe('background');
  });
  it('stops a persisted background service when Always permission is revoked', async () => {
    await repository.setRecording(true, 'background');
    mocks.location.getBackgroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(true);
    await tracking.reconcileTracking();
    expect(mocks.location.stopLocationUpdatesAsync).toHaveBeenCalledOnce();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
    expect(mocks.location.startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect((await repository.snapshot(false)).recording).toBe(true);
  });
  it('does not silently continue after background permission denial', async () => {
    mocks.location.requestBackgroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    await expect(tracking.startTracking(true)).rejects.toThrow('항상 허용');
    expect(mocks.location.startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect((await repository.snapshot(false)).recording).toBe(false);
  });
  it('allows map access without requesting any permission during startup', async () => {
    await tracking.reconcileTracking();
    expect(mocks.location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.location.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
  });
  it('does not mark recording active if native service startup fails', async () => {
    mocks.location.startLocationUpdatesAsync.mockRejectedValue(new Error('service failure'));
    await expect(tracking.startTracking(true)).rejects.toThrow('service failure');
    expect((await repository.snapshot(false)).recording).toBe(false);
  });
  it('lets the map open with recording stopped when the OS fails to restore a watcher', async () => {
    await repository.setRecording(true);
    await seedCandidate();
    mocks.location.watchPositionAsync.mockRejectedValueOnce(Error('native watch refused'));
    await tracking.reconcileTracking();
    expect(await repository.snapshot(false)).toMatchObject({
      status: 'uncertain',
      recording: false,
      candidate: null,
      diagnostics: { collectorMode: 'off' },
    });
    expect(mocks.location.getBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    await tracking.startTracking(false);
    expect((await repository.snapshot(false)).recording).toBe(true);
  });
  it('stops desired recording when foreground permission is revoked', async () => {
    await repository.setRecording(true, 'background');
    mocks.location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    await tracking.reconcileTracking();
    const state = await repository.snapshot(false);
    expect(state.recording).toBe(false);
    expect(state.status).toBe('uncertain');
  });
  it('drops a candidate when foreground-only recording leaves the screen', async () => {
    await tracking.startTracking(false);
    const now = Date.now();
    await repository.processObservation(
      () => ({
        candidate: {
          id: 'c',
          regionId: 'A',
          startedAt: now - 1000,
          lastObservedAt: now,
          confirmedAt: null,
        },
        confirmed: null,
        status: 'candidate',
        message: '',
      }),
      () => 'unused',
    );
    await tracking.onAppBackground();
    const state = await repository.snapshot(false);
    expect(state.candidate).toBeNull();
    expect(state.recording).toBe(true);
    expect(state.status).toBe('uncertain');
  });
  it('drops stale candidates on foreground restoration', async () => {
    await repository.setRecording(true);
    const now = Date.now();
    await repository.processObservation(
      () => ({
        candidate: {
          id: 'c',
          regionId: 'A',
          startedAt: now - 600000,
          lastObservedAt: now - 300000,
          confirmedAt: null,
        },
        confirmed: null,
        status: 'candidate',
        message: '',
      }),
      () => 'unused',
    );
    await tracking.reconcileTracking();
    expect((await repository.snapshot(false)).candidate).toBeNull();
  });
  it('does not start native recording in browser previews', async () => {
    mocks.platform.OS = 'web';
    await expect(tracking.startTracking(true)).rejects.toThrow('개발 빌드');
    expect(mocks.location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  });
  it('serializes repeated start and stop requests', async () => {
    await Promise.all([tracking.startTracking(false), tracking.stopTracking()]);
    expect((await repository.snapshot(false)).recording).toBe(false);
  });
  it('preserves a foreground candidate through a brief iOS inactive state', async () => {
    await tracking.startTracking(false);
    const now = Date.now();
    const candidate = {
      id: 'short-overlay',
      regionId: 'A',
      startedAt: now - 240000,
      lastObservedAt: now,
      confirmedAt: null,
    };
    await repository.processObservation(
      () => ({ candidate, confirmed: null, status: 'candidate', message: '확인 중' }),
      () => 'unused',
    );
    await tracking.onAppStateChange('inactive');
    await tracking.onAppStateChange('active');
    expect((await repository.snapshot(false)).candidate).toEqual(candidate);
    const subscription = await mocks.location.watchPositionAsync.mock.results[0].value;
    expect(subscription.remove).not.toHaveBeenCalled();
  });
  it.each(['ios', 'android'])(
    'does not open a %s foreground watch if the app left during the permission prompt',
    async (os) => {
      mocks.platform.OS = os;
      let leaving!: Promise<void>;
      mocks.location.requestForegroundPermissionsAsync.mockImplementationOnce(async () => {
        mocks.appState.currentState = 'background';
        leaving = tracking.onAppStateChange('background');
        return { status: 'granted' };
      });
      await tracking.startTracking(false);
      await leaving;
      expect(mocks.location.watchPositionAsync).not.toHaveBeenCalled();
      expect(await repository.snapshot(false)).toMatchObject({
        recording: true,
        candidate: null,
        diagnostics: { collectorMode: 'off' },
      });
      mocks.appState.currentState = 'active';
      await tracking.onAppStateChange('active');
      expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
      expect(mocks.location.requestForegroundPermissionsAsync).toHaveBeenCalledOnce();
    },
  );
  it('keeps a restored foreground session paused when launched in the background', async () => {
    await repository.setRecording(true);
    await seedCandidate();
    mocks.appState.currentState = 'background';
    await tracking.reconcileTracking();
    expect(mocks.location.watchPositionAsync).not.toHaveBeenCalled();
    const paused = await repository.snapshot(false);
    expect(paused.candidate).toBeNull();
    expect(paused.diagnostics.collectorMode).toBe('off');
    expect(paused.message).toContain('화면 밖');
    mocks.appState.currentState = 'active';
    await tracking.onAppStateChange('active');
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
    expect(mocks.location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  });
  it('recovers a missed return during initialization on the first visible health check', async () => {
    await repository.setRecording(true);
    mocks.appState.currentState = 'background';
    await tracking.reconcileTracking();
    await tracking.checkTrackingHealth();
    expect(mocks.location.watchPositionAsync).not.toHaveBeenCalled();
    // RootLayout ignores active events while the account and local records are loading.
    mocks.appState.currentState = 'active';
    await tracking.checkTrackingHealth();
    await tracking.checkTrackingHealth();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
    expect((await repository.snapshot(false)).diagnostics.collectorMode).toBe('foreground');
    expect(mocks.location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  });
  it('ignores a position delivered before the background listener runs', async () => {
    await tracking.startTracking(false);
    const callback = mocks.location.watchPositionAsync.mock.calls[0][1];
    mocks.appState.currentState = 'background';
    callback({ coords: { latitude: 37, longitude: 127, accuracy: 10 }, timestamp: Date.now() });
    expect(mocks.saveObservations).not.toHaveBeenCalled();
    await tracking.onAppStateChange('background');
    await tracking.stopTracking();
    mocks.appState.currentState = 'active';
    await tracking.checkTrackingHealth();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
  });
  it('does not resume a paused watch after a permission loss and subsequent grant', async () => {
    await tracking.startTracking(false);
    mocks.appState.currentState = 'background';
    await tracking.onAppStateChange('background');
    mocks.appState.currentState = 'active';
    mocks.location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    await tracking.checkTrackingHealth();
    const interrupted = await repository.snapshot(false);
    expect(interrupted.recording).toBe(false);
    expect(interrupted.message).toContain('위치 권한');
    mocks.location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'granted' });
    await tracking.onAppStateChange('active');
    await tracking.checkTrackingHealth();
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
    expect((await repository.snapshot(false)).recording).toBe(false);
  });
  it('stops a revoked lock-screen task without opening its fallback watch off screen', async () => {
    await tracking.startTracking(true);
    const candidate = await seedCandidate();
    mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(true);
    mocks.appState.currentState = 'background';
    await tracking.onAppStateChange('background');
    await tracking.reconcileTracking();
    expect((await repository.snapshot(false)).candidate).toEqual(candidate);
    expect(mocks.location.stopLocationUpdatesAsync).not.toHaveBeenCalled();
    mocks.location.getBackgroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
    await tracking.reconcileTracking();
    expect(mocks.location.stopLocationUpdatesAsync).toHaveBeenCalledOnce();
    expect(mocks.location.watchPositionAsync).not.toHaveBeenCalled();
    expect(await repository.snapshot(false)).toMatchObject({
      recording: true,
      recordingMode: 'background',
      candidate: null,
      diagnostics: { collectorMode: 'off' },
    });
    mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(false);
    mocks.appState.currentState = 'active';
    await tracking.onAppStateChange('active');
    expect(mocks.location.watchPositionAsync).toHaveBeenCalledOnce();
    expect((await repository.snapshot(false)).message).toContain('화면 잠금 권한');
  });
  it('stops foreground collection if the app backgrounds during native startup', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const remove = vi.fn();
    mocks.location.watchPositionAsync.mockImplementationOnce(() => {
      entered();
      return new Promise((resolve) => {
        release = () => resolve({ remove });
      });
    });
    const starting = tracking.startTracking(false);
    await started;
    const leaving = tracking.onAppStateChange('background');
    release();
    await Promise.all([starting, leaving]);
    expect(remove).toHaveBeenCalledOnce();
    const state = await repository.snapshot(false);
    expect(state.recording).toBe(true);
    expect(state.candidate).toBeNull();
    expect(state.status).toBe('uncertain');
    expect(state.diagnostics.collectorMode).toBe('off');
  });
  it.each(['ios', 'android'])('ignores fixes from before a new %s foreground watch', async (os) => {
    mocks.platform.OS = os;
    const started = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
    try {
      await tracking.startTracking(false);
      const callback = mocks.location.watchPositionAsync.mock.calls[0][1] as (
        location: LocationObject,
      ) => void;
      const deliver = (timestamp: number) =>
        callback({
          coords: { latitude: 37, longitude: 127, accuracy: 10 },
          timestamp,
        } as LocationObject);

      clock.mockReturnValue(started + 500);
      deliver(started - 31_032);
      deliver(started - 1);
      expect(mocks.saveObservations).not.toHaveBeenCalled();
      deliver(started);
      deliver(started + 36);
      expect(mocks.saveObservations.mock.calls.map(([samples]) => samples[0].timestamp)).toEqual([
        started,
        started + 36,
      ]);
    } finally {
      clock.mockRestore();
    }
  });
  it('ignores callbacks from a foreground subscription after leaving the screen', async () => {
    await tracking.startTracking(false);
    const callback = mocks.location.watchPositionAsync.mock.calls[0][1] as (
      location: LocationObject,
    ) => void;
    await tracking.onAppStateChange('background');
    callback({
      coords: { latitude: 37, longitude: 127, accuracy: 10 },
      timestamp: Date.now(),
    } as LocationObject);
    expect(mocks.saveObservations).not.toHaveBeenCalled();
    expect((await repository.snapshot(false)).candidate).toBeNull();
  });
  it('guards a foreground callback already waiting across an asynchronous save boundary', async () => {
    let release!: () => void;
    let entered!: () => void;
    const saving = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished!: Promise<void>;
    mocks.saveObservations.mockImplementationOnce((samples, shouldProcess) => {
      finished = (async () => {
        entered();
        await waiting;
        const sample = samples[0];
        await repository.processObservation(
          (previous) =>
            advanceDwell(
              previous,
              { ...sample, regionId: 'A', boundaryDistanceM: 500 },
              sample.timestamp,
              () => 'late-session',
            ),
          () => 'late-visit',
          { ...sample, receivedAt: sample.timestamp },
          shouldProcess,
        );
      })();
      return finished;
    });
    await tracking.startTracking(false);
    const callback = mocks.location.watchPositionAsync.mock.calls[0][1] as (
      location: LocationObject,
    ) => void;
    callback({
      coords: { latitude: 37, longitude: 127, accuracy: 10 },
      timestamp: Date.now(),
    } as LocationObject);
    await saving;
    await tracking.onAppStateChange('background');
    release();
    await finished;
    const state = await repository.snapshot(false);
    expect(state.recording).toBe(true);
    expect(state.diagnostics.collectorMode).toBe('off');
    expect(state.candidate).toBeNull();
    expect(state.visits).toHaveLength(0);
    expect(state.diagnostics.lastResetReason).toContain('화면 밖');
  });
  it('does not interrupt a replacement collector when an old save later fails', async () => {
    let rejectOld!: (error: Error) => void;
    mocks.saveObservations.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectOld = reject;
        }),
    );
    await tracking.startTracking(false);
    const callback = mocks.location.watchPositionAsync.mock.calls[0][1] as (
      location: LocationObject,
    ) => void;
    callback({
      coords: { latitude: 37, longitude: 127, accuracy: 10 },
      timestamp: Date.now(),
    } as LocationObject);
    await tracking.startTracking(false);
    const interrupt = vi.spyOn(repository, 'interruptCandidate');
    rejectOld(new Error('old collector disk failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(interrupt).not.toHaveBeenCalled();
    expect((await repository.snapshot(false)).diagnostics.collectorMode).toBe('foreground');
  });
});
describe('Android new subscription boundaries', () => {
  it.each(['resume', 'permission-fallback'])('uses a new foreground cutoff on %s', async (mode) => {
    mocks.platform.OS = 'android';
    const initial = 1_800_000_000_000;
    const restarted = initial + 40_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(initial);
    try {
      await tracking.startTracking(mode === 'permission-fallback');
      const watchers = mocks.location.watchPositionAsync.mock.calls;
      const fix = (timestamp: number) =>
        ({ coords: { latitude: 37, longitude: 127, accuracy: 10 }, timestamp }) as LocationObject;
      if (mode === 'resume') {
        expect(watchers).toHaveLength(1);
        await tracking.onAppStateChange('background');
        clock.mockReturnValue(restarted);
        await tracking.onAppStateChange('active');
        expect(watchers).toHaveLength(2);
        watchers[0][1](fix(restarted + 1));
      } else {
        expect(watchers).toHaveLength(0);
        mocks.location.hasStartedLocationUpdatesAsync.mockResolvedValue(true);
        mocks.location.getBackgroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
        clock.mockReturnValue(restarted);
        await tracking.checkTrackingHealth();
        expect(watchers).toHaveLength(1);
        expect(mocks.location.stopLocationUpdatesAsync).toHaveBeenCalled();
      }
      const [options, callback] = watchers[watchers.length - 1];
      expect(options.mayShowUserSettingsDialog).toBe(false);
      clock.mockReturnValue(restarted + 500);
      callback(fix(restarted - 31_032));
      callback(fix(restarted - 1));
      expect(mocks.saveObservations).not.toHaveBeenCalled();
      callback(fix(restarted));
      callback(fix(restarted + 36));
      expect(mocks.saveObservations.mock.calls.map(([samples]) => samples[0].timestamp)).toEqual([
        restarted,
        restarted + 36,
      ]);
      expect((await repository.snapshot(false)).diagnostics.collectorMode).toBe('foreground');
    } finally {
      clock.mockRestore();
    }
  });
});
