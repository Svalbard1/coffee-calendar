/**
 * UI-примитивы RB-UI1 (TB-8: RN primitives + минимальный theme-модуль).
 *
 * Малый набор компонентов на RN-примитивах (View/Text/Pressable/TextInput)
 * без сторонних UI-библиотек — решение владельца 2026-12-29.
 * Компоненты не содержат бизнес-логики: только представление и колбэки.
 */
import { ReactNode } from 'react';
import {
  Pressable,
  StyleProp,
  StyleSheet,
  Text,
  TextInput,
  TextStyle,
  View,
  ViewStyle,
} from 'react-native';

import { colors, radii, spacing, typography } from './theme';

/** Экран: фон приложения + стандартные отступы. */
export function Screen({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.screen, style]}>{children}</View>;
}

type ButtonVariant = 'primary' | 'secondary' | 'danger';

/** Кнопка: primary (акцент), secondary (контур), danger (удаление/архив). */
export function Button({
  label,
  onPress,
  variant = 'primary',
  disabled = false,
  style,
}: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const variantStyle =
    variant === 'primary'
      ? styles.buttonPrimary
      : variant === 'danger'
        ? styles.buttonDanger
        : styles.buttonSecondary;
  const textColor = variant === 'secondary' ? colors.accent : variant === 'danger' ? colors.dangerText : colors.accentText;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.button,
        variantStyle,
        pressed && !disabled ? styles.buttonPressed : null,
        disabled ? styles.buttonDisabled : null,
        style,
      ]}
    >
      <Text style={[styles.buttonLabel, { color: textColor }]}>{label}</Text>
    </Pressable>
  );
}

/** Текстовое поле с подписью. */
export function TextField({
  label,
  value,
  onChangeText,
  placeholder,
  keyboardType,
  multiline = false,
  style,
}: {
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  keyboardType?: 'default' | 'numeric';
  multiline?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View style={[styles.field, style]}>
      <Text style={typography.label}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.textMuted}
        keyboardType={keyboardType}
        multiline={multiline}
        accessibilityLabel={label}
        style={[styles.input, multiline ? styles.inputMultiline : null]}
      />
    </View>
  );
}

/** Чип-переключатель (метод, единица, помол, фильтр). */
export function Chip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[styles.chip, selected ? styles.chipSelected : null]}
    >
      <Text style={[styles.chipLabel, selected ? styles.chipLabelSelected : null]}>{label}</Text>
    </Pressable>
  );
}

/** Бейдж статуса (ACTIVE/ARCHIVED). */
export function Badge({ label, archived = false }: { label: string; archived?: boolean }) {
  return (
    <View style={[styles.badge, archived ? styles.badgeArchived : null]}>
      <Text style={[styles.badgeLabel, archived ? styles.badgeLabelArchived : null]}>{label}</Text>
    </View>
  );
}

/** Баннер ошибки (безопасный текст из store.error). */
export function ErrorBanner({ message }: { message: string }) {
  return (
    <View style={styles.errorBanner} accessibilityRole="alert">
      <Text style={styles.errorText}>{message}</Text>
    </View>
  );
}

/** Пустое состояние списка. */
export function EmptyState({ message }: { message: string }) {
  return (
    <View style={styles.empty}>
      <Text style={typography.caption}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
    padding: spacing.lg,
  },
  button: {
    borderRadius: radii.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonPrimary: { backgroundColor: colors.accent },
  buttonSecondary: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  buttonDanger: { backgroundColor: colors.danger },
  buttonPressed: { opacity: 0.8 },
  buttonDisabled: { opacity: 0.4 },
  buttonLabel: { fontSize: 15, fontWeight: '600' },
  field: { marginBottom: spacing.md },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontSize: 15,
    color: colors.text,
    marginTop: spacing.xs,
  },
  inputMultiline: { minHeight: 72, textAlignVertical: 'top' },
  chip: {
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginRight: spacing.sm,
    marginBottom: spacing.sm,
  },
  chipSelected: { borderColor: colors.accent, backgroundColor: colors.accent },
  chipLabel: { fontSize: 13, color: colors.text },
  chipLabelSelected: { color: colors.accentText, fontWeight: '600' },
  badge: {
    borderRadius: radii.pill,
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    alignSelf: 'flex-start',
  },
  badgeArchived: { backgroundColor: colors.textMuted },
  badgeLabel: { fontSize: 11, fontWeight: '700', color: colors.accentText },
  badgeLabelArchived: { color: colors.surface },
  errorBanner: {
    backgroundColor: colors.errorBackground,
    borderRadius: radii.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  errorText: { fontSize: 13, color: colors.danger },
  empty: { paddingVertical: spacing.xl, alignItems: 'center' },
});