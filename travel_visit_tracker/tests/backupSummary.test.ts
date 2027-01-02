import { describe, expect, it } from 'vitest';
import { sessionOwner, type Session } from '../src/services/authClient';
import type { VisitBackupState } from '../src/storage/outbox';
import { emptyRestoreState } from '../src/storage/restore';
import {
  backupSummary,
  pendingRestoreNotice,
  photoDeletionWarning,
  photoOpenError,
  syncedPhotoDeletion,
} from '../src/ui/backupSummary';

it('explains possible copy loss without promising that a gallery original still exists', () => {
  expect(photoDeletionWarning()).toContain('백업하지 않은 사진');
  expect(photoDeletionWarning(2)).toContain('이 중 2장');
  expect(photoDeletionWarning(1, 2)).toContain(
    '이 방문의 사진 2장 모두 서버에서 다시 받을 수 없습니다. 이 중 1장은 미전송입니다.',
  );
  expect(photoDeletionWarning(0, 1)).toContain('사진 1장은 서버에서 다시 받을 수 없습니다');
  expect(photoDeletionWarning(0, 1)).not.toContain('미전송');
  for (const warning of [photoDeletionWarning(), photoDeletionWarning(2)]) {
    expect(warning).toContain('앱 밖에도 사본');
    expect(warning).toContain('기기 사진첩은 변경하지 않습니다');
    expect(warning).not.toContain('원본은 남습니다');
  }
  expect(syncedPhotoDeletion).toContain('다시 받을 수 없습니다');
  expect(syncedPhotoDeletion).toContain('바로 지워지지 않습니다');
});

const session: Session = {
  user: { id: 1, username: 'test', email: 'test@example.invalid' },
  apiUrl: 'https://example.invalid',
  token: 'synthetic',
};
const owner = sessionOwner(session);
it('distinguishes previous downloads from local files without exposing the path', () => {
  const name = 'restored-556ec9c2-5034-4c7a-a96d-0ba9ecade24c.png';
  for (const base of ['visit-photos/', 'file:///private/example/visit-photos/']) {
    expect(photoOpenError(base + name)).toContain('기록 복원');
    expect(photoOpenError(base + name)).not.toContain(name);
    expect(photoOpenError(base + 'attachment.jpg')).toContain('백업 사본 확인하기');
  }
  expect(photoOpenError('file:///another/' + name)).not.toContain('기록 복원');
  expect(photoOpenError('https://example.invalid/visit-photos/' + name)).not.toContain('기록 복원');
  const held = photoOpenError('file:///private/example/visit-photos/attachment.jpg', true);
  expect(held).toContain('방문이 서버에서 삭제');
  expect(held).not.toMatch(/백업 사본 확인하기|기록 복원|attachment/);
  const deleted = photoOpenError('visit-photos/' + name, false, true);
  expect(deleted).toContain('다른 사본');
  expect(deleted).not.toMatch(/백업 사본 확인하기|기록 복원/);
});
it.each([
  [{ uncheckedPhotos: 2 }, '받은 사진 2장 점검 대기'],
  [{ damagedPhotos: 1 }, '다시 받을 사진 1장'],
] as const)('shows remaining file work without pending server rows (%o)', (counts, label) => {
  const state = { ...emptyRestoreState, ...counts };
  expect(pendingRestoreNotice(session, owner, state)).toBe(label);
  expect(pendingRestoreNotice(null, owner, state)).toBeNull();
  expect(pendingRestoreNotice(session, owner + '-other', state)).toBeNull();
});

it('counts a repair once without merging distinct photos based on totals', () => {
  const state = { ...emptyRestoreState, pendingPhotos: 1, damagedPhotos: 1 };
  expect(pendingRestoreNotice(session, owner, state)).toBe(
    '복원 대기 · 사진 1장\n별도로 다시 받을 사진 1장',
  );
  const repair = { ...state, queuedRepairs: 1 };
  expect(pendingRestoreNotice(session, owner, repair)).toBe('복원 대기 · 다시 받을 사진 1장');
  expect(pendingRestoreNotice(session, owner, { ...repair, pendingPhotos: 3, blocked: 1 })).toBe(
    '복원 대기 · 사진 3장 중 1장 다시 받기\n이 중 1건은 기기의 변경사항이나 파일을 확인해 주세요.',
  );
  expect(pendingRestoreNotice(session, owner + '-other', repair)).toBeNull();
});

it('shows the remaining download only for the matching account until it finishes', () => {
  const pending = { ...emptyRestoreState, pendingPhotos: 1 };
  expect(pendingRestoreNotice(session, owner, pending)).toBe('복원 대기 · 사진 1장');
  expect(pendingRestoreNotice(null, owner, pending)).toBeNull();
  expect(pendingRestoreNotice(session, owner + '-other', pending)).toBeNull();
  expect(pendingRestoreNotice(session, owner, emptyRestoreState)).toBeNull();
  const blocked = { ...pending, pendingVisits: 2, blocked: 1 };
  expect(pendingRestoreNotice(session, owner, blocked)).toContain('방문 2건 · 사진 1장\n이 중 1건');
});

const delayed: VisitBackupState = {
  autoEnabled: true,
  pendingVisits: 3,
  pendingPhotos: 2,
  lastSuccessAt: 1000,
  nextAttemptAt: 5000,
  connectionCheckAt: 3000,
  pauseReason: null,
};

describe('backup summary in settings', () => {
  it('hides queue counts on guest screens and during both directions of an account switch', () => {
    expect(backupSummary(null, 'guest', delayed)).toEqual({ kind: 'guest' });
    expect(backupSummary(null, owner, delayed)).toEqual({ kind: 'loading' });
    expect(backupSummary(session, 'guest', delayed)).toEqual({ kind: 'loading' });
    expect(backupSummary(session, owner + '-other', delayed)).toEqual({ kind: 'loading' });
  });

  it('keeps visits and photos separate and shows the earlier connection check', () => {
    expect(backupSummary(session, owner, delayed)).toEqual({
      kind: 'account',
      pendingVisits: 3,
      pendingPhotos: 2,
      lastSuccessAt: 1000,
      automatic: true,
      nextCheckAt: 3000,
      notice: null,
      canRetry: true,
    });
    expect(backupSummary(session, owner, { ...delayed, connectionCheckAt: 9000 }))
      .toMatchObject({ nextCheckAt: 5000 });
  });

  it('allows a manual retry with auto backup off and never promises an automatic retry', () => {
    expect(backupSummary(session, owner, { ...delayed, autoEnabled: false }))
      .toMatchObject({ automatic: false, nextCheckAt: null, canRetry: true });
  });

  it('does not offer a visit retry for pending photos or for a first backup', () => {
    for (const change of [{ pendingVisits: 0 }, { nextAttemptAt: null, lastSuccessAt: null }]) {
      expect(backupSummary(session, owner, { ...delayed, ...change }))
        .toMatchObject({ pendingPhotos: 2, nextCheckAt: null, canRetry: false });
    }
  });

  it.each([
    [null, null, '로그인'],
    ['synthetic', 'authentication', '로그인'],
    ['synthetic', 'conflict', '서버 기록'],
  ] as const)('requires account review on expired credentials or a pause (%s, %s)', (token, pauseReason, text) => {
    expect(backupSummary({ ...session, token }, owner, { ...delayed, pauseReason }))
      .toMatchObject({ notice: expect.stringContaining(text), canRetry: false, nextCheckAt: null });
  });
});
