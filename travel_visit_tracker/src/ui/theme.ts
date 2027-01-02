import { StyleSheet } from 'react-native';
export const colors = {
  background: '#0b191a',
  surface: '#142526',
  highlight: '#163c39',
  border: '#294344',
  mint: '#11d4c4',
  text: '#f0f7f5',
  muted: '#9cb5b3',
  amber: '#ffd58e',
  danger: '#ffa7a0',
};
export const space = { tight: 6, small: 8, item: 12, section: 16, inset: 18, screen: 20 };
export const radius = { chip: 10, photo: 12, button: 14, badge: 16, card: 20 };
export const sizes = { touch: 48, tabIcon: 24, progress: 8, smallProgress: 6 };
export const type = {
  label: { fontSize: 12, fontWeight: '600' },
  body: { fontSize: 14, lineHeight: 22 },
  button: { fontSize: 15, fontWeight: '700' },
  text: { fontSize: 16 },
  heading: { fontSize: 20, fontWeight: '600' },
  title: { fontSize: 30, fontWeight: '700' },
  count: { fontSize: 46, lineHeight: 56, fontWeight: '700' },
} as const;
export const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: space.screen, gap: space.section, paddingBottom: 2 * space.section },
  eyebrow: { ...type.label, color: colors.mint, fontWeight: '700', letterSpacing: 1.4 },
  title: { ...type.title, color: colors.text },
  heading: { ...type.heading, color: colors.text },
  body: { ...type.body, color: colors.muted },
  text: { ...type.text, color: colors.text },
  count: { ...type.count, color: colors.mint },
  card: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.card,
    padding: space.inset,
    gap: space.item,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.item,
  },
  button: {
    backgroundColor: colors.mint,
    borderRadius: radius.button,
    paddingHorizontal: space.inset,
    minHeight: sizes.touch,
    minWidth: sizes.touch,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { ...type.button, color: colors.background },
  secondary: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chip: {
    borderRadius: radius.chip,
    backgroundColor: colors.highlight,
    paddingHorizontal: space.item,
    paddingVertical: space.tight,
  },
  chipText: { ...type.label, color: colors.mint },
  error: { color: colors.danger, lineHeight: 22 },
});
