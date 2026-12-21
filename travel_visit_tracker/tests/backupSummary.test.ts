import { describe, expect, it } from 'vitest';
import { sessionOwner, type Session } from '../src/services/authClient';
import type { VisitBackupState } from '../src/storage/outbox';
import { backupSummary } from '../src/ui/backupSummary';

const session: Session = {
  user: { id: 1, username: 'test', email: 'test@example.invalid' },
  apiUrl: 'https://example.invalid',
  token: 'synthetic',
};
const owner = sessionOwner(session);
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
