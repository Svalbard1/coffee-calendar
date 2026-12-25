/**
 * Конфигурация Jest для Coffee Calendar (Stage 4.1 §6.8).
 *
 * preset jest-expo обеспечивает трансформацию TypeScript/JSX через
 * babel-preset-expo и собственное testEnvironment (nativeEnvironment) —
 * node-окружение с фиксом для ленивых Expo-глобалов winter runtime.
 * testEnvironment намеренно НЕ переопределяется: стандартный
 * jest-environment-node читает accessor-свойства глобалей при teardown,
 * что провоцирует require вне теста и падение с «require outside of the scope».
 *
 * Тесты инфраструктурного слоя БД работают с реальным SQLite (node:sqlite)
 * и не требуют DOM.
 */
module.exports = {
  preset: 'jest-expo',
  testMatch: ['<rootDir>/tests/**/*.test.ts'],
};