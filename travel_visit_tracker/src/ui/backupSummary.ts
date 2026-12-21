import { sessionOwner, type Session } from '../services/authClient';
import type { VisitBackupState } from '../storage/outbox';

export function nextVisitCheck(backup: VisitBackupState) {
  if (!backup.autoEnabled || !backup.pendingVisits || backup.pauseReason || backup.nextAttemptAt === null)
    return null;
  return Math.min(backup.nextAttemptAt, backup.connectionCheckAt ?? Infinity);
}

export function backupSummary(session: Session | null, ownerId: string, backup: VisitBackupState) {
  // Session and SQLite snapshots can arrive in either order during an account switch.
  if ((session ? sessionOwner(session) : 'guest') !== ownerId)
    return { kind: 'loading' } as const;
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
