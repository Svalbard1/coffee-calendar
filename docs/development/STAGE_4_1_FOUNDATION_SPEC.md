# Stage 4.1 — Application Foundation / Skeleton

**Статус (на момент подготовки handoff-пакета):** подготовленный следующий этап; не выполнен на 2026-12-24.
**Отметка (2026-12-24, финальный closeout):** Stage 4.1 завершён в рабочем дереве; native-проверки (Android Development Build + SQLCipher) выполнены, статус PASS WITH FINDINGS; актуальный статус — см. `docs/development/IMPLEMENTATION_STATUS.md`. Спецификация и acceptance criteria не изменялись.
**Зависимость:** утверждённый baseline в `docs/architecture/APPROVED_TECHNICAL_BASELINE.md`.
**Исполнитель:** Hermes Agent + локальная Qwen4; Codex координирует и независимо ревьюит.
**Решение о старте:** только по явной команде владельца.

## 1. Цель

Создать минимально запускаемый каркас Coffee Calendar в `apps/mobile` с Expo SDK 58, TypeScript, SQLCipher-enabled local DB infrastructure, SecureStore integration boundary, migration runner и минимальным экраном состояния. Это инфраструктурный этап. Предметные домены в нём не реализуются.

## 2. Предварительные проверки

До начала реализации:

- полный Git pre-check (branch/HEAD/status/staged/unstaged/untracked/remotes/upstream);
- фактический Node; требуется целевая линия 24.22.x;
- pnpm 12.15.0;
- наличие JDK 17+, Android SDK, adb и доступного Android emulator/device;
- проверить, что в `apps/mobile` нет неожиданного пользовательского кода;
- сверить актуальную совместимость пакетов с Expo SDK 58.

На Stage 4.0.1 в Ubuntu-окружении были обнаружены Node 26.15.1, pnpm 12.15.0, отсутствие JDK и Android SDK/adb. Это historical snapshot; всё повторно проверить. Не устанавливать системные пакеты без разрешения владельца. Если JDK/SDK отсутствуют — не имитировать успешный native build; ограничить scope тем, что реально проверяется.

## 3. Разрешённый scope

### 3.1. Инициализация

- создать Expo blank TypeScript приложение в `apps/mobile`;
- закрепить Node 24.22.x через `.nvmrc`, `engines` и package manager metadata;
- использовать pnpm workspace только в минимальном объёме, если это нужно;
- сохранить Expo SDK 58-согласованные версии и lockfile;
- не добавлять лишние зависимости.

### 3.2. Native development build

- подключить `expo-dev-client`, `expo-sqlite`, `expo-secure-store`;
- настроить `expo-sqlite` plugin с `useSQLCipher: true`;
- подготовить CNG/Prebuild;
- не использовать Expo Go для SQLCipher;
- не запускать `prebuild --clean` и не перезаписывать неожиданные native directories.

### 3.3. Database Layer

- создать единый контролируемый Database Layer;
- прямой SQL + Repository Layer; Drizzle не использовать;
- открывать БД с fail-closed проверкой `PRAGMA cipher_version` до `PRAGMA key` и до чтения пользовательских данных;
- при отсутствии SQLCipher останавливать открытие, не переходить к plain SQLite;
- устанавливать ключ до первого реального чтения и проверять его чтением БД;
- включать `PRAGMA foreign_keys = ON` для каждого соединения;
- настроить WAL и проверить фактическую поддержку в native-сборке;
- не отдавать raw connection в UI и произвольный код.

### 3.4. Транзакционная сериализация

Из-за поведения `withTransactionAsync` независимые запросы к одному соединению могут попасть в текущую транзакцию. Сделать программный механизм сериализации операций доступа к соединению. Покрыть конкурентные сценарии тестами. Не использовать `withExclusiveTransactionAsync` без отдельного решения FK/per-connection settings.

### 3.5. SecureStore boundary

- подключить `expo-secure-store`;
- предусмотреть модуль-провайдер ключа основной БД;
- не логировать ключи;
- не включать биометрию;
- не добавлять схему ротации/rekey;
- не создавать новый ключ поверх существующего файла БД, если ранее сохранённый ключ отсутствует.

Точная lifecycle policy ключа остаётся открытой. Если реализации требуется дополнительное решение (CSPRNG API, поведение uninstall/restore, key migration), зафиксировать варианты и остановиться на безопасной границе, не выбирать за владельца.

### 3.6. Migration Runner

- собственный runner с `PRAGMA user_version`;
- последовательные номера миграций;
- не пропускать версии;
- каждая миграция транзакционна;
- повышение версии схемы должно откатываться при ошибке;
- одна демонстрационная инфраструктурная миграция, без доменных таблиц.

### 3.7. Минимальный интерфейс

Один стартовый экран, который показывает состояние инициализации приложения и локальной БД/SQLCipher. Не выбирать навигацию, state management или UI-kit. Не превращать Stage 4.1 в проектирование всей дизайн-системы.

## 4. Запрещено

- Inventory, Recipe, BrewSession, Equipment, Finance, Maintenance;
- Full Backup, Full Restore, User Export;
- backend, API, auth/account, Docker и server sync;
- удалённые push/облачные функции;
- Navigation / State Management / UI-kit;
- биометрия, ротация ключа, окончательная key recovery policy;
- любые доменные миграции и бизнес-таблицы.

## 5. Проверки

Минимум:

- `tsc --noEmit`;
- unit tests;
- migration tests: success, rollback, version sequencing;
- tests Database Layer exception handling;
- concurrency/serialization test proving unrelated operation does not leak into active transaction;
- Expo config/dependency compatibility check;
- current Python checks (`scripts/ci/checks.py`, `scripts/ci/test_guard.py`);
- `git diff --check` and complete diff review.

Native-only, mandatory before claiming SQLCipher verified:

- Development Build on Android emulator/device;
- non-empty `PRAGMA cipher_version`;
- valid key: open and read DB;
- invalid key: first real read fails;
- app restart: DB can be reopened with stored key;
- no SQLite plaintext header in the encrypted DB file;
- transaction rollback in native SQLite/SQLCipher runtime.

If native prerequisites unavailable, mark these checks BLOCKED/SKIP with evidence. Do not represent a mock or plain SQLite as a SQLCipher pass.

## 6. Итоговый отчёт

Путь: `/tmp/coffee-calendar-stage-4-1-foundation.md`.

Report should include status PASS / PASS WITH FINDINGS / BLOCKED / FAIL, environment, exact dependency versions, new/changed files, DB architecture, SQLCipher guard, SecureStore boundary, migration runner, transaction serialization, all commands and exit codes, skipped tests, blockers, decisions still needed, full diff summary and Git state before/after.

## 7. Acceptance / stopping gate

Stage 4.1 считается завершённым только после review Codex и владельца. Даже при зелёных unit tests он не считается полностью прошедшим по SQLCipher, пока native Development Build проверки не выполнены. После сдачи остановиться; не начинать Inventory или другой домен.
