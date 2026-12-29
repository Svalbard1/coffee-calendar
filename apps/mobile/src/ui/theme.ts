/**
 * Theme-токены RB-UI1 (TB-8: RN primitives + минимальный theme-модуль).
 *
 * Решение владельца 2026-12-29: без сторонних UI-библиотек; токены —
 * единственное место, где живут цвета/отступы/типографика UI-слоя.
 * Тёмная тема не включается в этом срезе (открытый вопрос TB-8).
 */
import { TextStyle, ViewStyle } from 'react-native';

export const colors = {
  background: '#F6F1EA',
  surface: '#FFFFFF',
  border: '#E3D9CC',
  text: '#2B2118',
  textMuted: '#8A7663',
  accent: '#6F4E37',
  accentText: '#FFFFFF',
  danger: '#B3452E',
  dangerText: '#FFFFFF',
  success: '#3E7C4F',
  errorBackground: '#FBE9E4',
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
} as const;

export const typography = {
  title: { fontSize: 22, fontWeight: '700', color: colors.text } as TextStyle,
  subtitle: { fontSize: 15, fontWeight: '600', color: colors.text } as TextStyle,
  body: { fontSize: 15, color: colors.text } as TextStyle,
  caption: { fontSize: 13, color: colors.textMuted } as TextStyle,
  label: { fontSize: 13, fontWeight: '600', color: colors.textMuted } as TextStyle,
} as const;

export const radii = {
  sm: 6,
  md: 10,
  lg: 14,
  pill: 999,
} as const;

export const cardStyle: ViewStyle = {
  backgroundColor: colors.surface,
  borderRadius: radii.lg,
  borderWidth: 1,
  borderColor: colors.border,
  padding: spacing.lg,
};