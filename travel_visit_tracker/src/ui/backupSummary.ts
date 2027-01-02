import { sessionOwner, type Session } from '../services/authClient';
import type { VisitBackupState } from '../storage/outbox';
import { restoredPhotoUri, type RestoreState } from '../storage/restore';

// A restored or attached copy may be the only one on the device.
export function photoDeletionWarning(heldCount = 0, deletedVisitPhotos = heldCount) {
  let warning = '백업하지 않은 사진은 삭제하면 다시 받을 수 없습니다.';
  if (deletedVisitPhotos > 0) {
    const count = deletedVisitPhotos === 1 ? '1장은' : `${deletedVisitPhotos}장 모두`;
    warning = `서버에서 삭제된 방문입니다. 이 방문의 사진 ${count} 서버에서 다시 받을 수 없습니다.`;
    if (heldCount) warning += ` 이 중 ${heldCount}장은 미전송입니다.`;
  }
  return `${warning} 필요한 사진은 앱 밖에도 사본이 있는지 먼저 확인해 주세요. 기기 사진첩은 변경하지 않습니다.`;
}

export const syncedPhotoDeletion =
  '서버에 삭제가 반영되면 이 방문과 사진은 다시 받을 수 없습니다. 서버에 저장된 사진 파일은 바로 지워지지 않습니다.';

// This only selects help text. Recovery still requires an exact receipt in the repository.
export function photoOpenError(uri: string, held = false, unavailable = false) {
  if (unavailable)
    return '사진을 열 수 없습니다. 서버에서 방문이 삭제되어 이 사진은 다시 받을 수 없습니다. 다른 사본이 있는지 확인해 주세요.';
  if (held)
    return '사진을 열 수 없습니다. 방문이 서버에서 삭제돼 이 사진은 전송되지 않았습니다. 기기 사진첩을 확인해 주세요.';
  const path = uri.startsWith('file://') ? uri.split('/').slice(-2).join('/') : uri;
  return restoredPhotoUri(path)
    ? '사진을 열 수 없습니다. 같은 계정의 ‘기록 복원’에서 내려받은 사진을 점검해 주세요.'
    : '사진을 열 수 없습니다. ‘백업 사본 확인하기’가 보이면 눌러 보세요. 기기 사진첩에 원본이 남아 있는지도 확인해 주세요.';
}

// A failed download may already be in the queue. Only combine matching photo IDs.
export function restorePhotoLabels({
  pendingPhotos,
  damagedPhotos,
  queuedRepairs,
  unavailablePhotos,
}: RestoreState) {
  const separate = damagedPhotos - queuedRepairs;
  return {
    queued:
      queuedRepairs === 0
        ? null
        : queuedRepairs === pendingPhotos
          ? `다시 받을 사진 ${queuedRepairs}장`
          : `사진 ${pendingPhotos}장 중 ${queuedRepairs}장 다시 받기`,
    separate:
      [
        separate > 0 && `${pendingPhotos ? '별도로 ' : ''}다시 받을 사진 ${separate}장`,
        unavailablePhotos > 0 &&
          `서버에서 방문이 삭제되어 사진 ${unavailablePhotos}장은 다시 받을 수 없습니다.`,
      ]
        .filter(Boolean)
        .join('\n') || null,
  };
}

export function pendingRestoreNotice(
  session: Session | null,
  ownerId: string,
  state: RestoreState,
) {
  if (!session || sessionOwner(session) !== ownerId) return null;
  const { pendingVisits, pendingPhotos, blocked, uncheckedPhotos } = state;
  const photos = restorePhotoLabels(state);
  const lines: string[] = [];
  if (state.listIncomplete)
    lines.push('서버에서 방문과 사진 목록을 다 받지 못했어요. 계정에서 이어받을 수 있어요.');
  if (pendingVisits || pendingPhotos) {
    const counts = [
      pendingVisits && `방문 ${pendingVisits}건`,
      pendingPhotos && (photos.queued ?? `사진 ${pendingPhotos}장`),
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push(`복원 대기 · ${counts}`);
    if (blocked) lines.push(`이 중 ${blocked}건은 기기의 변경사항이나 파일을 확인해 주세요.`);
  }
  if (photos.separate) lines.push(photos.separate);
  if (uncheckedPhotos) lines.push(`받은 사진 ${uncheckedPhotos}장 점검 대기`);
  return lines.join('\n') || null;
}

export function backupActivity(app: {
  backupOwnerId: string;
  transferOwnerId: string | null;
  backupBusy: boolean;
  photoBackupBusy: boolean;
  restoreBusy: boolean;
}) {
  if (!app.backupBusy && !app.photoBackupBusy && !app.restoreBusy) return null;
  if (app.transferOwnerId !== app.backupOwnerId) return 'previous';
  if (app.backupBusy) return 'visit';
  return app.photoBackupBusy ? 'photo' : 'restore';
}

export function restoreEntry(
  session: Session | null,
  app: Parameters<typeof backupActivity>[0] & {
    restore: RestoreState;
    restoreNeedsLogin: boolean;
    transferNotice: 'photo' | 'restore' | null;
  },
) {
  if (!session || sessionOwner(session) !== app.backupOwnerId) return null;
  if (app.transferNotice === 'restore' && backupActivity(app) === 'restore')
    return {
      message: '기록을 받고 있어요. 완료될 때까지 앱을 열어 두세요.',
      action: '복원 진행 확인하기',
    };
  const notice = pendingRestoreNotice(session, app.backupOwnerId, app.restore);
  if (app.restoreNeedsLogin || (!session.token && notice))
    return {
      message: '기록을 이어받으려면 같은 계정으로 다시 로그인해 주세요.',
      action: '다시 로그인하기',
    };
  return notice ? { message: notice, action: '복원 대기 확인하기' } : null;
}

export const previousTransferMessage =
  '이전 작업을 마무리하고 있습니다. 끝나면 백업과 복원을 시작할 수 있습니다.';

export function nextVisitCheck(backup: VisitBackupState) {
  if (
    !backup.autoEnabled ||
    !backup.pendingVisits ||
    backup.pauseReason ||
    backup.nextAttemptAt === null
  )
    return null;
  return Math.min(backup.nextAttemptAt, backup.connectionCheckAt ?? Infinity);
}

export function backupSummary(session: Session | null, ownerId: string, backup: VisitBackupState) {
  // Session and SQLite snapshots can arrive in either order during an account switch.
  if ((session ? sessionOwner(session) : 'guest') !== ownerId) return { kind: 'loading' } as const;
  if (!session) return { kind: 'guest' } as const;

  const needsLogin = !session.token || backup.pauseReason === 'authentication';
  const conflict = backup.pauseReason === 'conflict';
  const notice = needsLogin
    ? '계정 설정에서 다시 로그인하고 방문 백업을 확인해 주세요.'
    : conflict
      ? '서버 기록과 달라 백업을 멈췄습니다. 계정 설정에서 기록을 확인해 주세요.'
      : null;
  return {
    kind: 'account',
    notice,
    automatic: backup.autoEnabled,
    pendingVisits: backup.pendingVisits,
    pendingPhotos: backup.pendingPhotos,
    lastSuccessAt: backup.lastSuccessAt,
    nextCheckAt: notice ? null : nextVisitCheck(backup),
    canRetry: !notice && backup.pendingVisits > 0 && backup.nextAttemptAt !== null,
  } as const;
}
