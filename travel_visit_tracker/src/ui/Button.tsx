import { Pressable, Text } from 'react-native';
import { colors, styles } from './theme';
export function Button({
  title,
  accessibilityLabel,
  onPress,
  secondary = false,
  disabled = false,
  expanded,
}: {
  title: string;
  accessibilityLabel?: string;
  onPress(): void;
  secondary?: boolean;
  disabled?: boolean;
  expanded?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      aria-expanded={expanded}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        secondary && styles.secondary,
        { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      <Text style={[styles.buttonText, secondary && { color: colors.text }]}>{title}</Text>
    </Pressable>
  );
}
