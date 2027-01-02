import { createRequire } from 'node:module';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AccountScreen from '../app/account';
import { sessionOwner, type Session } from '../src/services/authClient';
import { emptyRestoreState } from '../src/storage/restore';

const { renderToStaticMarkup } = createRequire(import.meta.url)('react-dom/server') as {
  renderToStaticMarkup(element: ReactElement): string;
};
const session: Session = {
  apiUrl: 'https://example.invalid',
  user: { id: 1, username: 'test', email: 'test@example.invalid' },
  token: 'synthetic',
};
const auth = { session: null as Session | null };
const app = {
  backupOwnerId: sessionOwner(session),
  backup: { pendingVisits: 0, pendingPhotos: 0, lastSuccessAt: null },
  photoBackup: { pendingPhotos: 0, backedUpPhotos: 0 },
  restore: emptyRestoreState,
  restoreNeedsLogin: false,
  restoreBusy: false,
  transferNotice: null as 'restore' | null,
  transferOwnerId: null as string | null,
  restoreRecords: vi.fn(),
};
const route = { intent: 'restore', canGoBack: vi.fn(), back: vi.fn(), replace: vi.fn() };
const alert = vi.fn();
const buttons = new Map<string, { disabled?: boolean; onPress(): void }>();

vi.mock('../src/store/useAuthStore', () => ({ useAuthStore: () => auth }));
vi.mock('../src/store/useAppStore', () => ({ useAppStore: () => app }));
vi.mock('../src/storage/database', () => ({ getRepository: vi.fn() }));
vi.mock('../src/ui/RegionPhotos', () => ({ RegionPhotos: () => null }));
vi.mock('../src/ui/Button', () => ({
  Button: (props: { title: string; disabled?: boolean; onPress(): void }) => {
    buttons.set(props.title, props);
    return props.title;
  },
}));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => route,
  get router() {
    return route;
  },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'main' }));
vi.mock('react-native', () => {
  const content = ({ children }: { children: ReactNode }) => children;
  return {
    Alert: { alert: (...args: unknown[]) => alert(...args) },
    Platform: { OS: 'ios' },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: content,
    View: content,
    ScrollView: content,
    TextInput: () => null,
  };
});

beforeEach(() => {
  vi.stubGlobal('__DEV__', false);
  vi.clearAllMocks();
  buttons.clear();
  route.canGoBack.mockReturnValue(true);
  route.intent = 'restore';
  app.backupOwnerId = sessionOwner(session);
  app.restore = emptyRestoreState;
  app.restoreNeedsLogin = false;
  app.restoreBusy = false;
  app.transferNotice = null;
  app.transferOwnerId = null;
  app.photoBackup = { pendingPhotos: 0, backedUpPhotos: 0 };
  auth.session = session;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function render() {
  return renderToStaticMarkup(createElement(AccountScreen));
}

it('shows progress instead of prompting for a second restore while receiving a list', () => {
  app.restoreBusy = true;
  app.transferOwnerId = app.backupOwnerId;
  app.transferNotice = 'restore';
  app.restore = { ...emptyRestoreState, listIncomplete: true };
  const text = render();
  expect(buttons.get('기록 받는 중')?.disabled).toBe(true);
  expect(text).not.toMatch(/복원하기|다 받지 못|이어받습니다/);
  expect(alert).not.toHaveBeenCalled();
});

it('keeps a failed list actionable without claiming a pending visit or photo', () => {
  app.restore = { ...emptyRestoreState, listIncomplete: true };
  const text = render();
  expect(text).toContain('이어받습니다');
  expect(text).not.toContain('복원 대기 방문 0건');
  buttons.get('기록 복원하기')!.onPress();
  expect(alert).toHaveBeenCalledOnce();
  expect(app.restoreRecords).not.toHaveBeenCalled();
});

it('prioritizes login after a restore 401 even before the saved token expires locally', () => {
  app.restoreNeedsLogin = true;
  const text = render();
  expect(text.indexOf('로그인 정보가 만료')).toBeLessThan(text.indexOf('다시 로그인'));
  expect([...buttons.keys()].slice(0, 2)).toEqual(['뒤로 가기', '로그인']);
  expect(buttons.get('기록 복원하기')?.disabled).toBe(true);
  buttons.get('기록 복원하기')!.onPress();
  expect(alert).not.toHaveBeenCalled();
});

it('separates past upload receipts from availability on a deleted visit', () => {
  app.restore = {
    ...emptyRestoreState,
    heldPhotoIds: ['held'],
    serverDeletedVisitIds: ['deleted'],
    pendingVisits: 1,
  };
  app.photoBackup = { pendingPhotos: 1, backedUpPhotos: 2 };
  const text = render();
  expect(text).toContain('전송 대기 1건 · 이전 서버 저장 확인 2개');
  expect(text).toContain('방문이 서버에서 삭제되면 다시 받을 수 없습니다');
  expect(text).toContain('전송 대기 중 1장');
  app.backupOwnerId = 'guest';
  expect(render()).not.toContain('이전 서버 저장 확인');
});

it('places restore first from records and waits for explicit confirmation', () => {
  const text = render();
  expect(text).toContain(session.user.email);
  expect(text).toContain(session.apiUrl);
  expect([...buttons.keys()].slice(0, 2)).toEqual(['뒤로 가기', '기록 복원하기']);
  expect(alert).not.toHaveBeenCalled();
  buttons.get('기록 복원하기')!.onPress();
  const choices = alert.mock.calls[0][2];
  expect(choices[0].style).toBe('cancel');
  expect(app.restoreRecords).not.toHaveBeenCalled();
  choices[1].onPress();
  expect(app.restoreRecords).toHaveBeenCalledExactlyOnceWith({
    ownerId: sessionOwner(session),
    token: session.token,
  });
  buttons.get('뒤로 가기')!.onPress();
  expect(route.back).toHaveBeenCalledOnce();
  expect(route.replace).not.toHaveBeenCalled();
});

it.each(['guest', 'expired'])('places login first when the session is %s', (kind) => {
  auth.session = kind === 'guest' ? null : { ...session, token: null };
  const text = render();
  if (kind === 'expired') {
    expect(text).toContain('로그인 정보가 만료됐습니다.');
    expect(text.indexOf('만료')).toBeLessThan(text.indexOf('다시 로그인'));
  } else {
    expect(text).not.toContain('만료');
  }
  expect([...buttons.keys()].slice(0, 2)).toEqual(['뒤로 가기', '로그인']);
  expect(buttons.get('기록 복원하기')?.disabled ?? true).toBe(true);
  expect(app.restoreRecords).not.toHaveBeenCalled();
});

it('waits for the matching storage snapshot and handles a direct link without history', () => {
  app.backupOwnerId = 'guest';
  route.canGoBack.mockReturnValue(false);
  render();
  expect(buttons.has('기록 복원하기')).toBe(false);
  buttons.get('내 지도 열기')!.onPress();
  expect(route.replace).toHaveBeenCalledExactlyOnceWith('/');
  expect(route.back).not.toHaveBeenCalled();
});

it('keeps the usual backup order for other entry points', () => {
  route.intent = '';
  render();
  const titles = [...buttons.keys()];
  expect(titles).toContain('방문 백업하기');
  expect(titles.indexOf('기록 복원하기')).toBeGreaterThan(titles.indexOf('방문 백업하기'));
});
