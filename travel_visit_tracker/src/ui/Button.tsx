import { Pressable, Text } from 'react-native';
import { colors, space, styles } from './theme';
export function Button({
  title,
  accessibilityLabel,
  onPress,
  secondary = false,
  disabled = false,
  expanded,
  selected,
}: {
  title: string;
  accessibilityLabel?: string;
  onPress(): void;
  secondary?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
}) {
  const outlined = secondary || selected === false;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, selected }}
      aria-expanded={expanded}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        selected !== undefined && { paddingHorizontal: space.item, maxWidth: '100%' },
        outlined && styles.secondary,
        { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      <Text style={[styles.buttonText, outlined && { color: colors.text }]}>{title}</Text>
    </Pressable>
  );
}
