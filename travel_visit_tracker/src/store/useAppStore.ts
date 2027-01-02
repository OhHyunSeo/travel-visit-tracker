import { UserFacingError, userMessage } from '../domain/userFacingError';
import { create } from 'zustand';
import * as Crypto from 'expo-crypto';
import { AppState } from 'react-native';
import type { AppSnapshot } from '../domain/types';
import { getRepository, repositoryForOwner } from '../storage/database';
import type { PhotoBackupState, VisitBackupState } from '../storage/outbox';
import { emptyRestoreState, type RestoredPhotoFile, type RestoreState } from '../storage/restore';
import { RestoreCoordinator } from '../services/restore';
import { RestoreClient } from '../services/restoreSync';
import { stageRestoredFile, inspectRestoredFile } from '../services/restoreFile';
import { restoreFetch } from '../services/restoreTransport';
import { sessionOwner } from '../services/authClient';
import { SavedLoginUnavailable, type StartupMode } from '../services/sessionManager';
import { VisitBackupCoordinator } from '../services/visitBackup';
import { VisitSyncClient } from '../services/visitSync';
import { visitFetch } from '../services/visitTransport';
import { PhotoBackupCoordinator } from '../services/photoBackup';
import { PhotoSyncClient } from '../services/photoSync';
import { preparePhotoFile, cleanupPreparedPhotoFiles } from '../services/photoFile';
import { photoFetch } from '../services/photoTransport';
import { attachPhoto, removePhotoFiles, resolvePhotoUri } from '../services/photos';
import { startTracking, stopTracking, reconcileTracking } from '../services/tracking';
import { useAuthStore } from './useAuthStore';

const initial: AppSnapshot = {
  visits: [],
  photos: [],
  candidate: null,
  recording: false,
  recordingMode: 'foreground',
  status: 'off',
  message: '',
  pending: 0,
  diagnostics: {
    lastSampleAt: null,
    accuracyM: null,
    gapMs: null,
    delayMs: null,
    lastResetAt: null,
    lastResetReason: null,
    collectorMode: 'off',
  },
};
const initialBackup: VisitBackupState = {
  autoEnabled: false,
  pendingVisits: 0,
  pendingPhotos: 0,
  lastSuccessAt: null,
  nextAttemptAt: null,
  connectionCheckAt: null,
  pauseReason: null,
};
export type BackupExpectation = { ownerId: string; token: string | null };
const matchesBackupAccount = (expected: BackupExpectation) => {
  const session = useAuthStore.getState().session;
  return (
    session !== null &&
    sessionOwner(session) === expected.ownerId &&
    session.token === expected.token
  );
};
async function maintainPhotoSnapshots(expected: BackupExpectation) {
  const current = () => matchesBackupAccount(expected) && AppState.currentState === 'active';
  if (!current()) return;
  const repository = await repositoryForOwner(expected.ownerId);
  if (!current()) return;
  await cleanupPreparedPhotoFiles({
    ownerId: expected.ownerId,
    isCurrent: current,
    removeAcknowledged: (snapshot, remove) =>
      repository.removeAcknowledgedPhotoSnapshot(snapshot, remove, current),
  });
}
const visitBackup = new VisitBackupCoordinator(
  () => useAuthStore.getState().session,
  repositoryForOwner,
  new VisitSyncClient(visitFetch, __DEV__),
  Date.now,
  () => AppState.currentState === 'active',
);
const photoBackup = new PhotoBackupCoordinator(
  () => useAuthStore.getState().session,
  repositoryForOwner,
  new PhotoSyncClient(photoFetch, __DEV__),
  preparePhotoFile,
  async (expected) => {
    if (!matchesBackupAccount(expected) || AppState.currentState !== 'active')
      throw new Error('사진 전송을 시작할 수 없습니다.');
    const result = await visitBackup.run(true);
    if (result.ownerId !== expected.ownerId || result.paused)
      throw new Error('방문 전송을 확인한 뒤 사진 백업을 다시 눌러 주세요.');
  },
  () => AppState.currentState === 'active',
);
const restore = new RestoreCoordinator(
  () => useAuthStore.getState().session,
  repositoryForOwner,
  new RestoreClient(restoreFetch, __DEV__),
  stageRestoredFile,
  inspectRestoredFile,
  () => AppState.currentState === 'active',
  (stop) => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') stop();
    });
    const captured = useAuthStore.getState().session;
    const unsubscribe = useAuthStore.subscribe((state) => {
      if (
        state.session?.token !== captured?.token ||
        (state.session ? sessionOwner(state.session) : null) !==
          (captured ? sessionOwner(captured) : null)
      )
        stop();
    });
    return () => {
      subscription.remove();
      unsubscribe();
    };
  },
);
type State = AppSnapshot & {
  ready: boolean;
  canOpenGuest: boolean;
  busy: boolean;
  error: string | null;
  backup: VisitBackupState;
  backupOwnerId: string;
  transferOwnerId: string | null;
  backupBusy: boolean;
  backupMessage: string | null;
  photoBackup: PhotoBackupState;
  photoBackupBusy: boolean;
  photoBackupMessage: string | null;
  restore: RestoreState;
  restoreBusy: boolean;
  restoreNeedsLogin: boolean;
  restoreMessage: string | null;
  transferNotice: 'photo' | 'restore' | null;
  dismissTransferNotice(): void;
  restoreRecords(expected: BackupExpectation, attachment?: RestoredPhotoFile): Promise<void>;
  initialize(mode?: StartupMode): Promise<void>;
  refresh(): Promise<void>;
  clearError(): void;
  tracking(enabled: boolean, background?: boolean): Promise<void>;
  developmentVisit(regionId: string): Promise<void>;
  addPhoto(visitId: string, expectedOwnerId: string): Promise<void>;
  deleteVisit(
    id: string,
    expectedOwnerId: string,
    expectedPhotoIds: readonly string[],
  ): Promise<void>;
  signIn(apiUrl: string, email: string, password: string, username?: string): Promise<void>;
  logout(): Promise<void>;
  checkAccount(): Promise<void>;
  importGuest(expectedOwner: string): Promise<void>;
  backupVisits(manual?: boolean, expected?: BackupExpectation): Promise<void>;
  setBackupEnabled(enabled: boolean, expected: BackupExpectation): Promise<void>;
  backupPhotos(expected: BackupExpectation): Promise<void>;
};
export const useAppStore = create<State>((set, get) => {
  const canShowTransferResult = (expected: BackupExpectation) =>
    get().transferOwnerId === expected.ownerId && matchesBackupAccount(expected);
  const action = async (
    operation: () => Promise<unknown>,
    fallback = '작업을 완료하지 못했습니다. 다시 시도해 주세요.',
  ) => {
    if (get().busy) return;
    set({ busy: true, error: null });
    try {
      try {
        await operation();
      } catch (error) {
        // A failed OS operation may already have stopped writes or cleared a candidate.
        await get()
          .refresh()
          .catch(() => undefined);
        throw error;
      }
      await get().refresh();
    } catch (error) {
      set({ error: userMessage(error, fallback) });
    } finally {
      set({ busy: false });
    }
  };
  return {
    ...initial,
    ready: false,
    canOpenGuest: false,
    busy: false,
    error: null,
    backup: initialBackup,
    backupOwnerId: 'guest',
    transferOwnerId: null,
    backupBusy: false,
    backupMessage: null,
    photoBackup: { pendingPhotos: 0, backedUpPhotos: 0 },
    photoBackupBusy: false,
    photoBackupMessage: null,
    restore: emptyRestoreState,
    restoreBusy: false,
    restoreNeedsLogin: false,
    restoreMessage: null,
    transferNotice: null,
    dismissTransferNotice: () => {
      if (!get().photoBackupBusy && !get().restoreBusy) set({ transferNotice: null });
    },
    clearError: () => set({ error: null }),
    refresh: async () => {
      const repository = await getRepository();
      const snapshot = await repository.snapshot(__DEV__);
      const backup = await repository.visitBackupState();
      const photoState = await repository.photoBackupState();
      const restoreState = await repository.restoration.state();
      if ((await getRepository()).ownerId !== repository.ownerId) return get().refresh();
      snapshot.photos = snapshot.photos.map((photo) => ({
        ...photo,
        uri: resolvePhotoUri(photo.uri),
      }));
      const previous = get();
      // Keep geometry inputs stable while only the dwell status changes.
      if (JSON.stringify(snapshot.visits) === JSON.stringify(previous.visits))
        snapshot.visits = previous.visits;
      if (JSON.stringify(snapshot.photos) === JSON.stringify(previous.photos))
        snapshot.photos = previous.photos;
      set({
        ...snapshot,
        backup,
        photoBackup: photoState,
        restore: restoreState,
        backupOwnerId: repository.ownerId,
        ...(previous.backupOwnerId !== repository.ownerId
          ? {
              // Drop the old account's progress, but keep the lock until the request settles.
              transferOwnerId: null,
              backupMessage: null,
              photoBackupMessage: null,
              restoreMessage: null,
              restoreNeedsLogin: false,
              transferNotice: null,
            }
          : {}),
      });
    },
    initialize: async (mode = 'saved') => {
      if (get().ready || get().busy || (mode === 'guest' && !get().canOpenGuest)) return;
      set({ busy: true, canOpenGuest: false, error: null });
      try {
        await useAuthStore.getState().initialize(mode);
        await get().refresh();
        await reconcileTracking();
        await get().refresh();
        set({ ready: true, error: null });
        const restoredSession = useAuthStore.getState().session;
        if (restoredSession?.token)
          void maintainPhotoSnapshots({
            ownerId: sessionOwner(restoredSession),
            token: restoredSession.token,
          }).catch(() => undefined);
        void useAuthStore
          .getState()
          .check()
          .catch(() => undefined);
      } catch (error) {
        set({
          canOpenGuest: error instanceof SavedLoginUnavailable,
          error: userMessage(error, '저장된 기록을 열지 못했습니다. 다시 시도해 주세요.'),
        });
      } finally {
        set({ busy: false });
      }
    },
    tracking: (enabled, background = false) =>
      action(
        () => (enabled ? startTracking(background) : stopTracking()),
        '위치 수집 상태를 확인하지 못했습니다. 기록 설정을 확인해 주세요.',
      ),
    signIn: (...args) =>
      action(async () => {
        await useAuthStore.getState().signIn(...args);
        // Signing back into the same account keeps its queue, not the expired login prompt.
        if (get().restoreNeedsLogin)
          set({
            restoreNeedsLogin: false,
            restoreMessage: null,
            ...(get().transferNotice === 'restore' ? { transferNotice: null } : {}),
          });
      }),
    logout: () => action(() => useAuthStore.getState().logout()),
    checkAccount: () => action(() => useAuthStore.getState().check()),
    importGuest: (owner) => action(() => useAuthStore.getState().importGuest(owner)),
    setBackupEnabled: async (enabled, expected) => {
      let changed = false;
      await action(async () => {
        if (!matchesBackupAccount(expected))
          throw new UserFacingError('로그인 정보가 바뀌었습니다. 현재 계정을 다시 확인해 주세요.');
        const repository = await repositoryForOwner(expected.ownerId);
        await repository.setVisitBackupEnabled(enabled, () => matchesBackupAccount(expected));
        if (matchesBackupAccount(expected)) {
          changed = true;
          set({
            backupMessage: enabled
              ? '자동 방문 백업을 켰습니다. 앱 화면을 열어 둔 동안 전송합니다.'
              : '자동 방문 백업을 껐습니다. 대기 기록은 기기에 보관합니다.',
          });
        }
      });
      if (enabled && changed && matchesBackupAccount(expected)) void get().backupVisits(false);
    },
    backupVisits: async (manual = true, renderedAccount) => {
      if (
        !get().ready ||
        get().busy ||
        get().backupBusy ||
        get().photoBackupBusy ||
        get().restoreBusy
      )
        return;
      const session = useAuthStore.getState().session;
      if (!session?.token) return;
      const expected = { ownerId: sessionOwner(session), token: session.token };
      if (
        get().backupOwnerId !== expected.ownerId ||
        (renderedAccount && !matchesBackupAccount(renderedAccount))
      )
        return;
      const state = get().backup;
      if (
        !manual &&
        (AppState.currentState !== 'active' ||
          !state.autoEnabled ||
          state.pauseReason !== null ||
          state.pendingVisits === 0 ||
          (state.nextAttemptAt !== null &&
            state.nextAttemptAt > Date.now() &&
            (state.connectionCheckAt === null || state.connectionCheckAt > Date.now())))
      )
        return;
      set({ backupBusy: true, backupMessage: null, transferOwnerId: expected.ownerId });
      let message: string | null = null;
      try {
        const result = await visitBackup.run(manual);
        if (
          matchesBackupAccount(expected) &&
          result.ownerId === expected.ownerId &&
          !result.paused &&
          result.message
        )
          message = result.message;
      } catch {
        if (matchesBackupAccount(expected))
          message = '방문 백업을 확인하지 못했습니다. 대기 기록은 보관 중입니다.';
      } finally {
        try {
          await get().refresh();
          if (canShowTransferResult(expected) && message) set({ backupMessage: message });
        } catch {
          if (canShowTransferResult(expected))
            set({ backupMessage: '전송 상태를 다시 읽지 못했습니다. 기기 기록을 확인해 주세요.' });
        }
        set({ backupBusy: false, transferOwnerId: null });
      }
    },
    backupPhotos: async (renderedAccount) => {
      if (
        !get().ready ||
        get().busy ||
        get().backupBusy ||
        get().photoBackupBusy ||
        get().restoreBusy
      )
        return;
      const session = useAuthStore.getState().session;
      if (
        !session?.token ||
        !renderedAccount ||
        AppState.currentState !== 'active' ||
        !matchesBackupAccount(renderedAccount) ||
        get().backupOwnerId !== renderedAccount.ownerId
      )
        return;
      const expected = { ownerId: sessionOwner(session), token: session.token };
      set({
        photoBackupBusy: true,
        photoBackupMessage: null,
        transferOwnerId: expected.ownerId,
        transferNotice: 'photo',
      });
      let message: string | null = null;
      try {
        const result = await photoBackup.run(expected);
        if (matchesBackupAccount(expected) && result.ownerId === expected.ownerId)
          message = result.message;
        await maintainPhotoSnapshots(expected).catch(() => undefined);
      } catch {
        if (matchesBackupAccount(expected))
          message = '사진 전송을 확인하지 못했습니다. 사진과 대기 작업은 기기에 보관 중입니다.';
      } finally {
        try {
          await get().refresh();
          if (canShowTransferResult(expected) && message) set({ photoBackupMessage: message });
        } catch {
          if (canShowTransferResult(expected))
            set({
              photoBackupMessage:
                '사진 전송 상태를 다시 읽지 못했습니다. 대기 작업을 확인해 주세요.',
            });
        }
        set({
          photoBackupBusy: false,
          transferOwnerId: null,
          transferNotice: get().photoBackupMessage ? 'photo' : null,
        });
      }
    },
    restoreRecords: async (renderedAccount, attachment) => {
      if (
        !get().ready ||
        get().restoreNeedsLogin ||
        get().busy ||
        get().backupBusy ||
        get().photoBackupBusy ||
        get().restoreBusy
      )
        return;
      if (
        !renderedAccount?.token ||
        !matchesBackupAccount(renderedAccount) ||
        AppState.currentState !== 'active' ||
        get().backupOwnerId !== renderedAccount.ownerId
      )
        return;
      const expected = { ownerId: renderedAccount.ownerId, token: renderedAccount.token };
      set({
        restoreBusy: true,
        restoreMessage: null,
        transferOwnerId: expected.ownerId,
        transferNotice: attachment ? null : 'restore',
      });
      let message: string | null = null;
      let needsLogin = false;
      try {
        const result = await restore.run(attachment ? { ...expected, attachment } : expected);
        if (matchesBackupAccount(expected) && result.ownerId === expected.ownerId) {
          message = result.message;
          needsLogin = result.needsLogin === true;
        }
      } catch {
        if (matchesBackupAccount(expected))
          message = '복원 상태를 확인하지 못했습니다. 기기의 기록은 보관 중입니다.';
      } finally {
        try {
          await get().refresh();
          if (canShowTransferResult(expected) && message)
            set({ restoreMessage: message, restoreNeedsLogin: needsLogin });
        } catch {
          if (canShowTransferResult(expected))
            set({
              restoreMessage: '복원 상태를 다시 읽지 못했습니다. 기기의 기록을 확인해 주세요.',
            });
        }
        set({
          restoreBusy: false,
          transferOwnerId: null,
          transferNotice: !attachment && get().restoreMessage ? 'restore' : null,
        });
      }
    },
    developmentVisit: (regionId) =>
      action(async () => {
        if (!__DEV__) throw new Error('개발 빌드에서만 사용할 수 있습니다.');
        await (await getRepository()).developmentVisit(regionId, Crypto.randomUUID(), Date.now());
      }),
    addPhoto: (visitId, expectedOwnerId) =>
      action(
        () => attachPhoto(visitId, expectedOwnerId),
        '사진 첨부를 확인하지 못했습니다. 방문 내역과 기기 저장 공간을 확인해 주세요.',
      ),
    deleteVisit: (id, expectedOwnerId, expectedPhotoIds) =>
      action(async () => {
        const repository = await getRepository();
        if (repository.ownerId !== expectedOwnerId)
          throw new UserFacingError('계정이 바뀌었습니다. 방문 기록을 다시 열어 주세요.');
        const uris = await repository.deleteVisit(
          id,
          Crypto.randomUUID(),
          Date.now(),
          expectedPhotoIds,
        );
        await get().refresh();
        await removePhotoFiles(uris);
      }, '방문과 사진의 삭제 결과를 확인하지 못했습니다. 방문 내역을 다시 확인해 주세요.'),
  };
});
