import { describe, expect, it } from 'vitest';
import { visitGuide } from '../src/ui/recordingStatus';

const settings = { pathname: '/(tabs)/settings', params: { intent: 'recording' } };

describe.each(['collection', 'records', 'region'] as const)(
  '%s before the first visit',
  (context) => {
    it('offers a recording choice without starting a location request', () => {
      const guide = visitGuide(context, { recording: false, status: 'off' }, false);
      expect(guide).toMatchObject({ route: settings, action: '기록 방식 선택' });
      expect(guide.hint).toContain('5분');
    });

    it('takes an active user to the map even before the first sample', () => {
      for (const status of ['waiting', 'candidate', 'outside', 'uncertain'] as const) {
        expect(visitGuide(context, { recording: true, status }, false)).toMatchObject({
          route: '/',
          action: '내 지도에서 확인',
        });
      }
    });

    it('keeps interruption and unfinished shutdown separate from starting', () => {
      const inactive = { recording: false };
      const interrupted = visitGuide(context, { ...inactive, status: 'uncertain' }, false);
      const stopping = visitGuide(context, { ...inactive, status: 'stop-pending' }, false);
      expect(interrupted).toMatchObject({ route: settings, action: '기록 설정 확인' });
      expect(interrupted.hint).toContain('중단');
      expect(stopping).toMatchObject({ route: settings, action: '종료 상태 확인' });
      expect(stopping.hint).toContain('종료');
    });

    it('keeps the web preview navigable without offering tracking', () => {
      const guide = visitGuide(context, { recording: false, status: 'off' }, true);
      expect(guide).toMatchObject({ route: '/', action: '내 지도 둘러보기' });
      expect(guide.hint).toContain('휴대폰 앱');
    });
  },
);
