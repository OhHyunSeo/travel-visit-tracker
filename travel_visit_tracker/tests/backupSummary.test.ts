import { describe, expect, it } from 'vitest';
import { sessionOwner, type Session } from '../src/services/authClient';
import type { VisitBackupState } from '../src/storage/outbox';
import { emptyRestoreState } from '../src/storage/restore';
import { backupSummary, pendingRestoreNotice } from '../src/ui/backupSummary';

const session: Session = {
  user: { id: 1, username: 'test', email: 'test@example.invalid' },
  apiUrl: 'https://example.invalid',
  token: 'synthetic',
};
const owner = sessionOwner(session);
it.each([
  [{ uncheckedPhotos: 2 }, '받은 사진 2장 점검 대기'],
  [{ damagedPhotos: 1 }, '다시 받을 사진 1장'],
] as const)('shows remaining file work without pending server rows (%o)', (counts, label) => {
  const state = { ...emptyRestoreState, ...counts };
  expect(pendingRestoreNotice(session, owner, state)).toBe(label);
  expect(pendingRestoreNotice(null, owner, state)).toBeNull();
  expect(pendingRestoreNotice(session, owner + '-other', state)).toBeNull();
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
