/**
 * Версия приложения для manifest.json (RB-BK1, план §2.3).
 *
 * Источник — поле `version` в package.json (proposal утверждён
 * владельцем 2026-12-26; resolveJsonModule доступен через
 * expo/tsconfig.base). Константа детерминирована: значение стабильно
 * на протяжении сборки и версионируется вместе с приложением.
 */
import packageJson from '../../package.json';

/** Версия приложения (package.json `version`). */
export const APP_VERSION: string = packageJson.version;