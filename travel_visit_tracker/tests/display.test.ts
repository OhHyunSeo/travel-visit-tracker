import { createRequire } from 'node:module';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import TabLayout from '../app/(tabs)/_layout';
import { Button } from '../src/ui/Button';
import { CollectionBadge, ProgressTrack } from '../src/ui/CollectionProgress';
import { colors, styles } from '../src/ui/theme';

const { renderToStaticMarkup: render } = createRequire(import.meta.url)('react-dom/server') as {
  renderToStaticMarkup(element: ReactElement): string;
};

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  Text: ({ children }: { children: ReactNode }) => children,
  Pressable: ({
    accessibilityState: state,
    children,
  }: {
    accessibilityState: { selected?: boolean };
    children: ReactNode;
  }) => createElement('button', { 'aria-pressed': state.selected }, children),
  View: ({
    accessible,
    accessibilityLabel,
    accessibilityValue,
    children,
  }: {
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityValue?: { text: string };
    children: ReactNode;
  }) =>
    createElement(
      'div',
      {
        'aria-label': accessible ? accessibilityLabel : undefined,
        'aria-valuetext': accessible ? accessibilityValue?.text : undefined,
      },
      children,
    ),
}));
vi.mock('react-native-svg', () => ({
  default: ({ children }: { children: ReactNode }) => createElement('svg', null, children),
  Path: 'path',
  Circle: 'circle',
}));
vi.mock('expo-router', () => ({
  Tabs: Object.assign(({ children }: { children: ReactNode }) => children, {
    Screen: ({
      options,
    }: {
      options: {
        title: string;
        tabBarIcon: (props: { color: string; focused: boolean }) => ReactElement;
      };
    }) =>
      createElement(
        'button',
        null,
        options.title,
        options.tabBarIcon({ color: '#fff', focused: true }),
      ),
  }),
}));

it('keeps all four tab labels alongside distinct icons', () => {
  const tabs = render(createElement(TabLayout));
  expect(tabs.match(/[^>]+(?=<svg>)/g)).toEqual(['내 지도', '기록', '수집 현황', '설정']);
  expect(new Set(tabs.match(/<path d="[^"]+"/g)).size).toBe(4);
});

it('exposes active and inactive record filters and keeps the minimum touch size', () => {
  for (const selected of [true, false]) {
    expect(render(createElement(Button, { title: '사진', selected, onPress: vi.fn() }))).toContain(
      `aria-pressed="${selected}"`,
    );
  }
  expect(styles.button.minHeight).toBeGreaterThanOrEqual(48);
  expect(styles.button.minWidth).toBeGreaterThanOrEqual(48);
});

it('announces counts once and names the next collection goal without relying on color', () => {
  const counts = { count: 9, total: 228 };
  expect(render(createElement(ProgressTrack, { ...counts, label: '방문한 지역' }))).toContain(
    '전체 228곳 중 9곳',
  );
  expect(render(createElement(ProgressTrack, counts))).not.toContain('aria-');
  const badge = { name: '동네 탐험가', threshold: 10, earned: false, next: true };
  expect(render(createElement(CollectionBadge, badge))).toContain(
    '동네 탐험가, 다음 배지, 서로 다른 지역 10곳 방문',
  );
});

it('retains contrast for labels, filters and collection states', () => {
  function luminance(hex: string) {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  for (const background of [colors.background, colors.surface, colors.highlight])
    for (const label of [colors.mint, colors.text, colors.muted])
      expect((luminance(label) + 0.05) / (luminance(background) + 0.05)).toBeGreaterThanOrEqual(
        4.5,
      );
});
