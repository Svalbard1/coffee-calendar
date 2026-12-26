# Coffee Calendar — актуальное состояние проекта

**Снимок состояния:** 2026-12-26 (после RB-BK2 среза и публикации коммита `0497167` в `origin/main`)
**Назначение:** актуальная точка восстановления контекста для Codex и Hermes. Повторно проверять локальный Git перед каждой реализационной задачей.

**Обновление 2026-12-26 (Full Restore data layer / RB-BK2, срез 2 из 3):** ограниченный restore-срез (план утверждён владельцем 2026-12-26: Q1 — вариант B, in-place транзакционный restore со снятием/восстановлением 7 DELETE-триггеров на время транзакции; Q2 — политика manifest: `backup_format_version` ≠ 1 → отказ, неизвестные поля игнорировать, `app_version` informational; Q3 — состав без UI/файловых операций/новых зависимостей/User Export/checksums) реализован и опубликован. `src/backup/`: zip-reader (ZIP STORE + CRC32 reader, незашифрованный LO-3), csv-parser, restore-types, restore-validation (проверка manifest/CSV/строк/типов/связей ДО замены — LO-6), full-restore (одна транзакция: снятие триггеров → DELETE всего → восстановление триггеров → INSERT в FK-порядке → пост-проверки → COMMIT; любой сбой → ROLLBACK, активная БД нетронута), расширение errors (`RESTORE_ARCHIVE_ERROR`, `RESTORE_MANIFEST_ERROR`, `RESTORE_RELATION_ERROR`). Миграций нет — Restore не изменяет схему (v4). Коммит `0497167` (`feat: add Full Restore data layer (RB-BK2)`, 10 файлов, +2435/−0), запушен в `origin/main`. Native-верификация на Nothing A142: **PASS 14/14** (A1–E1: fresh init + ключ, seed canary, native buildFullBackup, restore round-trip 8 таблиц, trigger parity, защита после restore, идемпотентность, отказы CRC/manifest/FK с нетронутой целью, боевая БД read-only, cleanup) — отчёт `/tmp/coffee-calendar-native-bk2-verification-report.md`; run1 B5 FAIL — дефект harness'а (сравнение состояния после tombstone B4 с архивом), исправлен в harness, продуктовый код не редактировался. Полный Jest — 452/452 (23 suites). Вне среза: User Export (срез 3), UI, файловые операции, кросс-версионная политика, контрольные суммы.

**Обновление 2026-12-26 (Full Backup data layer / RB-BK1, срез 1 из 3):** ограниченный Backup-срез (план утверждён владельцем 2026-12-26 целиком: CSV-proposal §2.1, ручной ZIP-writer STORE+CRC32, file-local коды ошибок, `resolveJsonModule`, CD offset 0 для пустого архива) реализован и опубликован. `src/backup/`: CSV-сериализатор RFC 4180 (ISO 8601 UTC, null vs `""`, tombstone-записи включены, порядок PK ASC), entity-export (8 CSV), ручной минимальный ZIP-writer (STORE, CRC32 IEEE, DOS-дата 1980-01-01, без зависимостей, незашифрованный LO-3), manifest v1 (3 поля; версия приложения импортом из `package.json`), детерминированная сборка `buildFullBackup` (байт-идентичный архив на неизменных данных). Миграций нет — Backup не изменяет схему. Коммит `fe81806` (`feat: add Full Backup data layer (RB-BK1)`, 13 файлов, +1688/−0), запушен в `origin/main`. Native-верификация на Nothing A142: **PASS 26/26** (P1 fresh+empty backup, P2 seed+backup+детерминизм+ZIP-структура, P3 боевая БД read-only) — отчёт `/tmp/coffee-calendar-native-bk1-verification-report.md`. Полный Jest — 372/372 (19 suites). Внешняя верификация формата Python zipfile — PASS. Вне среза: Full Restore (срез 2), User Export (срез 3), UI, attachments, контрольные суммы.

**Обновление 2026-12-26 (Inventory data layer / RB-INV1, миграция 004):** ограничен Inventory-срез (план утверждён владельцем 2026-12-26: Q1а/Q2а/Q3а/Q4а) реализован и опубликован. Миграция 004: таблицы `coffee_lot` (класс A, tombstone `deleted_at`) и `inventory_movement` (класс B, append-only) + 2 no-physical-delete триггера + 3 индекса (включая UNIQUE `op_id`). Domain `src/domain/inventory/` (типы, валидация, lifecycle: остаток SUM, правила компенсации), `InventoryRepository` (`createLot`/`updateLot`/`recordMovement`/`getBalance`/`voidMovement`). Коммит `7c9516f` (`feat: add Inventory data layer (RB-INV1)`), запушен в `origin/main`. Native-верификация на Nothing A142: **PASS 25/25** (RUN 1 18/18 P1–P2 + RUN 2 7/7 P3–P4; upgrade боевой БД v3→v4 верифицирован с сохранением данных) — отчёт `/tmp/coffee-calendar-native-004-verification-report.md`. Полный Jest — 311/311 (15 suites). App DB на устройстве — v4.

**Обновление 2026-12-26 (BrewSession data layer / RB-BS1, миграция 003):** ограничен BrewSession-срез (вариант A; owner-решение RB-BS1 от 2026-12-25, commit `6226652`) реализован и опубликован. Migration 003: таблицы `brew_session`, `recipe_snapshot`, `recipe_snapshot_ingredient`, `brew_void` + 4 no-physical-delete триггера (B-4/B-8/B-10, D1). Domain `src/domain/brew-session/` (types, validation B-1..B-13, lifecycle), `BrewSessionRepository`. Коммит `87a5515` (`feat: add BrewSession data layer (RB-BS1)`), запушен в `origin/main`. Native-верификация на Nothing A142: **PASS 24/24** (P1–P4: fresh v0→v3, schema/constraints, reopen, upgrade v2→v3) — отчёт `/tmp/coffee-calendar-native-003-verification-report.md`. Полный Jest — 234/234 (12 suites). App DB на устройстве — v3.

**Обновление 2026-12-25:** ограниченный локальный Recipe data layer по owner-approved RB-1 реализован, прошёл независимое ревью Codex (PASS) и опубликован в `origin/main`. Stage 4.1 и документационный closeout также опубликованы. Реализованы доменная модель и валидация, каталог методов, миграция 002 и Repository Layer; полный Jest — 138/138, Recipe-suite — 92/92. Native SQLCipher для Recipe-миграции 002 отдельно проверен на реальном устройстве (Nothing A142, реальный upgrade v1→v2, данные не повреждены) — 2026-12-25, вердикт PASS 29/29 (P1–P4); юнит-тесты миграций используют Node SQLite и native-проверку не заменяют. UI и остальные домены не реализованы; `DOMAIN_MODEL.md` сохраняет статус DRAFT.

## 1. Git baseline

Фактическое состояние проверено `git status`, `git rev-parse` и сравнением с upstream (`git ls-remote origin refs/heads/main`) 2026-12-26, в двух состояниях:

- Repository: `Svalbard1/coffee-calendar` (origin: https://github.com/Svalbard1/coffee-calendar.git)
- Branch: `main`
- До текущей актуализации: HEAD `0497167` (`feat: add Full Restore data layer (RB-BK2)`, 10 файлов, +2435/−0) на 1 коммит впереди `origin/main` (`ca4d184`); рабочее дерево чистое.
- После актуализации: HEAD = docs-коммит RB-BK2 closeout (этот файл); push в `origin/main` выполняется после docs-коммита.
- Последние коммиты: `0497167 feat: add Full Restore data layer (RB-BK2)`; `ca4d184 docs: record RB-BK1 closeout in IMPLEMENTATION_STATUS`; `fe81806 feat: add Full Backup data layer (RB-BK1)`.
- Stage 4.1, Recipe local data layer (002), BrewSession data layer (003), Inventory data layer (004), Full Backup data layer (RB-BK1), Full Restore data layer (RB-BK2) и документационные closeout'ы закоммичены; публикация в `origin/main` — после push (см. выше).

Это снимок на 2026-12-26, не замена свежему `git status`. На старте следующей задачи Hermes обязан заново проверить фактические branch/HEAD/status/remotes.

## 2. Фактическое состояние реализации

Stage 4.1 Application Foundation **реализован, прошёл native-проверки и опубликован**. Состав по фактически присутствующим файлам:

- корень репозитория: pnpm workspace — `package.json` (`packageManager: pnpm@12.15.0`, scripts `mobile:typecheck` / `mobile:test`), `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.nvmrc` = 24.22.2, engines node `>=24.22.0 <25.0.0`;
- `apps/mobile/`: Expo SDK 58 (`expo ~58.1.5`), React Native 0.88.2, React 19.3.0, TypeScript ~6.0.3, jest-expo ~58.0.18; `app.json` — plugins `expo-dev-client` и `expo-sqlite {useSQLCipher: true}`, package `com.svalbard1.coffeecalendar`, version 1.0.0; `index.ts` регистрирует `App` (временный harness удалён, раздел 7);
- Database Layer (`src/db/`): единое соединение на жизненный цикл приложения; сериализация доступа через `SerialMutex` (строгая FIFO-очередь, `src/db/mutex.ts`); `withTransactionAsync` из expo-sqlite намеренно не используется (документированная семантика: не эксклюзивен); SQLCipher guard и probe-чтение ключа на уровне `RawSqlExecutor` (`src/db/sqlcipher-guard.ts`); классификатор ошибок (`src/db/errors.ts`, в том числе `DATABASE_KEY_MISMATCH`);
- CSPRNG (`src/db/csprng.ts`): ключ 32 байта; источник — `expo-crypto ~58.0.9`, `Crypto.getRandomBytesAsync` (по comment-метке в файле — решение владельца 2026-12-24); синхронный `getRandomBytes` запрещён из-за задокументированного fallback на `Math.random` в development;
- Key provider (`src/db/key-provider.ts`): ключ создаётся только при первом запуске новой БД, хранится в `expo-secure-store` отдельно от БД и backup;
- Migration Runner (`src/db/migrations/`): собственный runner на `PRAGMA user_version` (`runner.ts`: BEGIN IMMEDIATE...COMMIT, rollback при ошибке, запрет пропуска версий); миграции 001 (`infrastructure_meta`), 002 (Recipe), 003 (BrewSession) и 004 (Inventory);
- Recipe data layer (RB-1): `src/domain/recipe/` (типы, каталог, UUIDv7, валидация, lifecycle), `src/repositories/recipe-repository.ts`, таблицы Recipe/ingredients; локальная реализация без UI, синхронизации;
- BrewSession data layer (RB-BS1, ограниченный срез вариант A): `src/domain/brew-session/` (типы, валидация B-1..B-13, lifecycle), `src/repositories/brew-session-repository.ts`, миграция 003 (`brew_session`, `recipe_snapshot`, `recipe_snapshot_ingredient`, `brew_void` + 4 no-physical-delete триггера); локальная реализация без UI, синхронизации, расхода/Inventory, Equipment;
- Inventory data layer (RB-INV1, ограниченный срез): `src/domain/inventory/` (типы, валидация, lifecycle: остаток SUM, правила компенсации), `src/repositories/inventory-repository.ts`, миграция 004 (`coffee_lot`, `inventory_movement` + 2 no-physical-delete триггера + 3 индекса, включая UNIQUE `op_id`); локальная реализация без UI, синхронизации, расхода (`MOVEMENT_CONSUMPTION`/RD-B4), `stock_conflict` (D-3) и себестоимости (RD-B2);
- Backup data layer (RB-BK1, ограниченный срез 1 из 3): `src/backup/` (types, errors, CSV-сериализатор RFC 4180, entity-export 8 CSV, ручной ZIP-writer STORE+CRC32, manifest v1, детерминированная сборка `buildFullBackup`); без миграций (схема не изменяется); вне среза: Full Restore (срез 2), User Export (срез 3), UI, attachments, контрольные суммы;
- Full Restore data layer (RB-BK2, ограниченный срез 2 из 3): `src/backup/` (zip-reader STORE+CRC32, csv-parser, restore-types, restore-validation до замены, in-place транзакционный full-restore со снятием/восстановлением 7 DELETE-триггеров, errors); без миграций (схема не изменяется, v4); вне среза: User Export (срез 3), UI, файловые операции, кросс-версионность, контрольные суммы;
- минимальный стартовый экран `App.tsx` (состояние инфраструктуры);
- тесты: `apps/mobile/tests/` — 23 suites, полный Jest 452/452; `tsc --noEmit` чист. SQLite unit tests используют Node SQLite и не заменяют native SQLCipher-проверку;
- `apps/mobile/android/**` — сгенерирован CNG во время native-проверок, игнорируется `.gitignore` (`/android`), в git не входит; debug APK собран и установлен на устройство (native-отчёт, раздел 5).

Recipe, BrewSession, Inventory и Backup: ограниченные локальные data layers реализованы; UI не реализован. Inventory — ограниченный срез (RB-INV1): партии кофе и журнал движений (PURCHASE/ADJUSTMENT/VOID), остаток SUM, tombstone, компенсация через `correction_of`; колонка `brew_session_id` в журнале — NULL-колонка (заготовка RD-B4, Q4а). Backup — RB-BK1 (1 из 3): детерминированная сборка ZIP (8 CSV + manifest v1) на реальном SQLCipher; Full Restore реализован (RB-BK2, 2 из 3): in-place транзакционный restore с проверками до замены (LO-6), round-trip и trigger-parity верифицированы на устройстве; User Export (срез 3) не реализован. Не реализованы: расход/списание (`MOVEMENT_CONSUMPTION`, RD-B4→D-3), `stock_conflict`/`negative_balance` (D-3), себестоимость (RD-B2), Equipment, Finance, Maintenance. BrewSession — ограниченный срез (вариант A): RecipeSnapshot + история приготовлений, без расхода (`BrewLogCoffeeConsumption`/`InventoryMovement`), связей Equipment и стоимости. Navigation, State Management и UI Kit не выбраны (TB-8 — Open / not selected).

## 3. Завершённые работы

| Этап | Результат | Статус |
|---|---|---|
| Stage 1 | Foundation документации, структура репозитория, CI skeleton и safety rules | Завершён |
| Stage 2A / Inventory | Модель Inventory в `DOMAIN_MODEL.md` | Проектирование завершено |
| Stage 2A / Recipe | RD-1…RD-4 | Проектирование и решения завершены; доменный документ остаётся Draft целиком |
| Stage 2B / BrewSession | `BREW_SESSION_PROPOSAL.md`, Б-1…Б-13, RD-B1…B5 | Проектирование; документ DRAFT |
| Stage 2C / Equipment | `EQUIPMENT_PROPOSAL.md`, EQ-1…EQ-15, owner invariants | Проектирование; документ DRAFT |
| Междоменное согласование | BrewSession × Equipment, Variant A; amendments Б-4/Б-12, EQ-14 | Approved 2026-12-22 |
| Stage 3B | Финальный аудит доменных/архитектурных решений | PASS WITH FINDINGS; findings учтены в документации |
| Stage 3C.1–3C.4.3.1 | Local-only документационная адаптация, MVP/Roadmap/Handoff | Изменения вошли в commit `984050e` |
| Stage 4.0.1 | Read-only technology baseline review | Завершён; отчёт `/tmp/coffee-calendar-stage-4-0-1-technology-baseline.md` |
| Stage 4.1 | Application Foundation: Expo SDK 58 каркас, Database Layer + SerialMutex, Migration Runner, SecureStore key provider, SQLCipher, native-проверки на реальном устройстве | **PASS WITH FINDINGS**; опубликован в `847506b`; отчёты — раздел 11 |
| Recipe local data layer (RB-1, 2026-12-25) | Типы и инварианты Recipe, закрытый каталог, миграция 002, локальный Repository Layer | **PASS**; независимое ревью Codex; опубликован в `847506b`; native SQLCipher проверен на устройстве (PASS 29/29, 2026-12-25, отчёт — §11) |
| BrewSession data layer (RB-BS1, 2026-12-26) | Ограниченный срез (вариант A): типы/валидация B-1..B-13/lifecycle, миграция 003 (4 таблицы + 4 no-physical-delete триггера), BrewSessionRepository | **PASS**; Lead-ревью PASS WITH FINDINGS (наблюдения приняты/отложены); native-верификация PASS 24/24 (P1–P4, Nothing A142); опубликован в `87a5515`; отчёт — §11 |
| Inventory data layer (RB-INV1, 2026-12-26) | Ограниченный срез: типы/валидация/lifecycle, миграция 004 (`coffee_lot` + `inventory_movement` + 2 триггера + 3 индекса), InventoryRepository (остаток SUM, tombstone, компенсация) | **PASS**; native-верификация PASS 25/25 (P1–P4, Nothing A142); опубликован в `7c9516f`; отчёт — §11 |
| Full Backup data layer (RB-BK1, 2026-12-26) | Ограниченный срез 1 из 3: CSV-сериализатор RFC 4180, entity-export (8 CSV), ручной ZIP-writer (STORE+CRC32, без зависимостей), manifest v1, детерминированная сборка `buildFullBackup` | **PASS**; native-верификация PASS 26/26 (P1–P3, Nothing A142); опубликован в `fe81806`; отчёт — §11 |
| Full Restore data layer (RB-BK2, 2026-12-26) | Ограниченный срез 2 из 3: ZIP-reader (STORE+CRC32), CSV-parser, restore-validation (manifest/CSV/типы/связи до замены), in-place транзакционный full-restore (FK-порядок, снятие/восстановление 7 DELETE-триггеров, пост-проверки) | **PASS**; native-верификация PASS 14/14 (A1–E1, Nothing A142); опубликован в `0497167`; отчёт — §11 |
| Documentation closeout (2026-12-24) | Handoff-документы пакета, Часть 8 в `OWNER_DECISIONS.md`, навигация в `README.md`, датированная пометка в `PROJECT_HANDOFF.md`, этот `IMPLEMENTATION_STATUS.md` | Опубликован в `f599a1f`; следующий этап не запускался |

## 4. Что утверждено владельцем

- Local-only (LO-1): данные локально; повседневная работа offline; нет backend, обязательного developer account или server sync.
- Full Backup: ручной незашифрованный ZIP, отдельные CSV по сущностям, ссылки через ID, `manifest.json` с минимумом полей; место выбирает пользователь.
- No Backup Encryption (LO-3): ZIP без пароля/шифрования; приложение предупреждает о доступности содержимого получившему архив.
- SQLCipher (LO-4): основная локальная БД должна быть зашифрована; решение об отмене backup encryption не отменяет SQLCipher.
- Full Restore (LO-6): полное замещение, без merge; проверки до замены; ошибка не должна менять активную БД; можно восстановить на новом устройстве без исходного SQLCipher key.
- Full Backup и User Export — разные функции; User Export CSV/JSON сохраняет отдельное назначение.
- Full Backup, Full Restore и User Export включены в MVP решением владельца 2026-12-24. Остальной общий состав MVP не утверждён.
- Технологический baseline от 2026-12-24 (Часть 8; TB-1…TB-7 — owner-approved; TB-8 — Open / not selected; TB-9 — граница ADR-0001): RN + Expo + TypeScript; Expo SDK58; RN 0.88.x; React 19.3.0; TypeScript ~6.0.3; Node 24.22.x; pnpm 12.15.0; expo-sqlite 58.x + SQLCipher; CNG/Prebuild; expo-dev-client; direct SQL + Repository Layer без Drizzle; migrations через `PRAGMA user_version`; `expo-secure-store`; централизованный контролируемый доступ к DB connection.
- Источник CSPRNG для ключа БД — `expo-crypto ~58.0.9`, метод `Crypto.getRandomBytesAsync` (по comment-метке в `src/db/csprng.ts` — решение владельца 2026-12-24; синхронный `getRandomBytes` запрещён). Детали lifecycle ключа (схема генерации/ротации, rekey, потеря ключа, iOS Keychain persistence, биометрия) остаются открытыми в границах TB-6.
- Решение владельца от 2026-12-25 о baseline ограниченного Recipe-среза (`OWNER_DECISIONS.md` Часть 10, RB-1, Approved 2026-12-25): действующие `docs/domain/DOMAIN_MODEL.md` §§2.3–2.8 — реализационный baseline ограниченного локального Recipe-среза; применяются RD-1…RD-4 и UP-1/UP-2; общий `DOMAIN_MODEL.md` сохраняет статус DRAFT; другие домены, открытые решения и содержание вне Recipe-среза не утверждаются. D-3 остаётся открытой и не блокирует Recipe-срез; Inventory/BrewSession с `stock_conflict` — вне границ этого решения.

Полная формулировка технологий — в `docs/architecture/APPROVED_TECHNICAL_BASELINE.md`; owner-решение зарегистрировано как **Часть 8** (2026-12-24: TB-1…TB-7 — owner-approved; TB-8 — Open / not selected; TB-9 — граница ADR-0001) в `docs/decisions/OWNER_DECISIONS.md`.

## 5. Stage 4.1 — native-проверки и итог

- Итоговый вердикт native-проверок Stage 4.1: **PASS WITH FINDINGS**. Все шесть обязательных проверок §5 спеки Stage 4.1 выполнены на реальном устройстве и прошли на нативном SQLCipher runtime (не на моках, не на plain SQLite).
- Устройство: Nothing A142 (Pacman), Android 17 (API 37), arm64-v8a. Приложение — Development Build `com.svalbard1.coffeecalendar` (debug, versionName 1.0.0), установлен через `adb install -r`; запуск с Metro dev server через deep-link; Expo Go не использовался. Сборка: `gradlew assembleDebug` — BUILD SUCCESSFUL.
- SQLCipher runtime: **4.17.0 community** — факт. значение `PRAGMA cipher_version` на устройстве.
- Результаты проверок:
  - `PRAGMA cipher_version` непустой — PASS (4.17.0 community);
  - валидный ключ: открытие + чтение (canary + baseline-миграция) — PASS;
  - неверный ключ: ошибка на первом реальном чтении, отдельная тестовая БД — PASS (`DATABASE_KEY_MISMATCH`, состояние `failed`);
  - останов и перезапуск приложения: открытие прежней БД сохранённым ключом — PASS (`keyCreated=false`, canary фазы A читается после рестарта);
  - отсутствие plaintext SQLite header у зашифрованного файла — PASS (3 файла: основная БД, тестовая БД, WAL; заголовки не совпадают с `SQLite format 3\0`);
  - rollback транзакции на нативном SQLCipher runtime — PASS (строка отсутствует после rollback, соединение живо, последующий commit персистируется);
  - бонус (помимо §5): per-connection PRAGMA — PASS (`journal_mode='wal'`, `foreign_keys=1`).
- Находки — исключительно окружение/процесс (N1–N9, раздел 6); продуктовый код `src/db/**` при native-проверках не изменялся.
- Ограничения честности (из отчёта): проверка заголовков фиксирует только отсутствие plaintext-заголовка у трёх файлов (полный дифф-анализ содержимого не делался); фикстуры ключей A/B детерминированные (боевой ключ генерируется CSPRNG и в отчёте не фигурирует); прогон выполнен на Android 17 (API 37) — поведение на других версиях ОС не проверялось.
- **Следующий этап владельцем не утверждён и не запускается автоматически.** Stage 4.1 завершён как проверочный этап; его код, Recipe-срез и документационный closeout опубликованы в двух коммитах (см. §1).

## 6. Stage 4.1 — находки (N1–N9, статусы не повышались)

Перечень по отчёту `/tmp/coffee-calendar-stage-4-1-native-android.md` (раздел 5). Статусы находок не повышались; продуктовый код не затронут:

- **N1.** CNG автоматически перезаписал scripts в `apps/mobile/package.json` (`expo start --android` → `expo run:android`, `expo start --ios` → `expo run:ios`; детерминированная миграция `@expo/cli`). Значения восстановлены оригинальные — файл возвращён в состояние владельца. Adoption нового формата (`expo run:*`) — решение владельца; зависимости CNG не трогал.
- **N2.** Два бага временного harness (исправлены по ходу, на продукт не влияли): (а) ключи SecureStore содержали символ U+2026 '…' — expo-secure-store требует `[A-Za-z0-9._-]`; (б) `getFirst<T>` возвращал строку-объект вместо скаляра. После исправлений прогон полностью чистый; подтверждена корректность fail-closed пути harness'а и обработчика ошибок.
- **N3.** Android 17 (API 37) требует runtime-разрешение `ACCESS_LOCAL_NETWORK` для localhost-TCP (Metro через `adb reverse`). Разрешение выдано `pm grant` (debuggable-установка, owner-операция). Для продукта не потребуется (приложение не ходит в localhost), но для dev-build на Android 17 — учесть.
- **N4.** Quirks устройства: keyguard/экран зависали в чёрном рендере — лечится циклом `input keyevent KEYCODE_SLEEP` → `KEYCODE_WAKEUP`; `svc power stayon true` поставлен на время проверок и возвращён в `false`; deep-link формат `exp+<slug>://?__expo_url=…` подтверждён по `@expo/cli` и фактической доставке intent'а.
- **N5.** `ClassNotFoundException: expo.modules.splashscreen.SplashScreenManager` при старте + `E DevLauncherController: Failed to hide splash` — non-fatal: в `app.json` нет splash-конфига, процесс жив, бандл загружается, harness отработал. Косметика dev-client'а.
- **N6.** SDK root был неполон (platform-tools, cmake 3.22.1, ndk 27.1.12297006, platforms;android-36) — доустановлено sdkmanager'ом в provided root `/tmp/coffee-calendar-android-sdk` (не системные пакеты).
- **N7.** Ресурсы сборки: gradle требовал урезанной кучи (`-Xmx1536m`, `--max-workers=4`, `-Dkotlin.daemon.jvmargs=-Xmx1024m`) и ограничения ABI (`-PreactNativeArchitectures=arm64-v8a`) — без правки сгенерированных файлов. Дважды сборку убивал таймаут фонового процесса (600s, SIGTERM) — артефакт инфраструктуры исполнителя, не ошибка сборки (dmesg чист, не OOM).
- **N8.** Окружение исполнителя: pnpm отсутствовал (использован локальный bin), системный node v26.15.1 не соответствовал `engines` (использован nvm v24.22.2).
- **N9.** Состояние устройства после проверок: приложение установлено (Development Build); данные harness'а остались в sandbox приложения (`files/SQLite/*.db`, `shared_prefs/SecureStore.xml`) — свежие тестовые данные, пользовательских нет; Metro остановлен, `adb reverse` снят, `stayon` возвращён. Установленный APK — нативная оболочка продукта; JS-бандл dev-build грузит с dev-сервера при каждом запуске, поэтому после восстановления `index.ts` следующий запуск даст продуктовый вход (native-часть не менялась).

## 7. Временный harness (использовался и удалён)

- Для native-проверок §5 использовался временный test-only harness `apps/mobile/native-runtime-checks.tsx`, собранный на продуктовых классах (`CoffeeCalendarDatabase` / `createApplicationDatabase` / `BUILT_IN_MIGRATIONS` / SecureStore-адаптер); подключён через `index.ts` на время проверок.
- После проверок `index.ts` восстановлен (снова `registerRootComponent(App)`), а сам harness-файл **удалён** (`rm`, exit 0) по команде владельца 2026-12-24. Это единственный файл, изменённый при cleanup; `git rm` не использовался (файл был untracked), индекс не тронут.
- Исторический Git-снимок сразу после cleanup 2026-12-24: ссылок на harness в коде нет; `tsc --noEmit` → 0; тогда untracked вернулись к 17 записям, tracked-modified 0, staged 0. Текущий Git-снимок см. §1.
- Тестовые данные проверок — отдельные БД (`native-check-wrongkey.db`, отдельная запись SecureStore); пользовательские данные устройства не затрагивались.
- Подробности — `/tmp/coffee-calendar-stage-4-1-harness-cleanup.md` (вердикт CLEANUP COMPLETE, без отклонений).

## 8. Обязательные ограничения

Ограничения Stage 4.1 (по пакетной версии и спеке) действовали на этапе Foundation; актуализированы после его выполнения:

- Не выбирать Navigation, State Management или UI Kit — остаются не выбранными (TB-8: Open / not selected).
- Не использовать Drizzle (TB-5); не подключать ORM или сторонний migration framework без отдельного решения владельца.
- Не создавать backend или Docker deployment (LO-1).
- На этапе Stage 4.1 не реализовывать Inventory, Recipe, BrewSession, Equipment, Finance, Maintenance, Backup/Restore/Export. Обновление 2026-12-25: отдельный ограниченный локальный Recipe data layer реализован по RB-1; UI и остальные домены остаются вне реализации.
- Не реализовывать ротацию SQLCipher key, обязательную биометрию или backup ключа без решения владельца (TB-6 граница).
- Expo Go не является целевой средой проверки SQLCipher (TB-4) — при native-проверках не использовался.
- Не объявлять native SQLCipher проверенным без Development Build на реальном/эмулируемом устройстве — требование выполнено: Development Build на реальном Android-устройстве, раздел 5.

## 9. Открытые доменные зависимости и вопросы

Таблица сохранена (пакетная версия); обновление 2026-12-24 (решения владельца по точности массы и температуры, `OWNER_DECISIONS.md` Часть 9 UP-1/UP-2): D-1 и D-4 разрешены — миграции не выполняются; статусы остальных строк не менялись:

| ID | Содержание | Влияние |
|---|---|---|
| D-1 | Миграция единиц массы до мг | **Разрешено решением владельца 2026-12-24 (`OWNER_DECISIONS.md` Часть 9, UP-1):** масса остаётся в целых граммах; миграция в мг не выполняется; не менять молча существующую модель |
| D-2 / P-5 | Мультивалютность | Открыта; суммы разных валют не складывать без политики |
| D-3 | `stock_conflict` для локально подтверждённого перерасхода и блокировки дальнейшего потребления | Обязательная открытая зависимость для RD-B4 |
| D-4 | Шкала температуры: целые °C → десятые доли °C | **Разрешено решением владельца 2026-12-24 (`OWNER_DECISIONS.md` Часть 9, UP-2):** температура остаётся в целых °C; миграция на десятые доли °C не выполняется |
| D-5 | Транспортный контракт BrewSessionEquipment | Исторически открыт, не блокирует Local-only локальную реализацию |
| RD-2 | Asset для `brew_method_espresso` | Иллюстрация отсутствует; не подменять другим типом изображения |
| EQ-11 | Минимальные дескрипторы Equipment и asset bindings | Открытый технический вопрос |
| P-11 | Объём/механизм уведомлений об обслуживании | Неоднозначен; нельзя решать самостоятельно |
| RD-4 extension | Запрет старта с tombstone Recipe | Не утверждён; RD-4 явно относится к ARCHIVED Recipe |
| BrewSession cost | Формула и правило округления | Открыты; `calculated_cost` nullable до решения |
| Backup/Restore | **RB-BK1 и RB-BK2 закрыты (планы утверждены владельцем 2026-12-26):** CSV-сериализация RFC 4180, manifest v1, ZIP-writer STORE+CRC32; Full Restore — in-place транзакционный (вариант B): FK import order и atomic staging strategy закрыты. Открыты: cross-version compatibility (политика будущих версий manifest), checksums, manifest extensions; User Export — срез 3 (RB-UE1) | Открытые технические вопросы |
| N-20 | Privacy policy | Обязательна до публичного релиза; содержание ещё не разработано |

Дополнительно открыты (не закрывались этим closeout): детали lifecycle ключа БД (TB-6 граница: генерация/ротация, rekey, потеря ключа, iOS Keychain persistence, биометрия); adoption формата scripts `expo run:*` после CNG (находка N1 — решение владельца).

## 10. Документы с историческим/ограниченным статусом

- `docs/adr/ADR-0001-proposed-stack.md` остаётся Proposed как документ целиком. Частичное утверждение текущего client baseline (Часть 8, TB-1…TB-7; граница TB-9) записывается отдельно и не утверждает старую backend-часть ADR.
- `docs/adr/ADR-0002-local-first-data.md` остаётся Proposed как документ целиком; его старые server sync предложения не входят в текущий scope.
- `docs/architecture/overview.md` описывает старую mobile + backend модель и не должен применяться как действующая архитектура без сверки с LO-1 и новым baseline.
- `docs/architecture/ARCHITECTURE_PROPOSAL_v0.3.md` содержит исторические предложения о backup encryption и sync; применяются только совместимые с owner decisions части.
- `docs/development/PROJECT_HANDOFF.md` содержит исторические утверждения, что Stage 3C был не закоммичен и HEAD был `a3bd8f6`; они устарели после `984050e`. Позднейшие Git-снимки в handoff также исторические. Для фактического состояния использовать этот документ и проверять Git заново.
- Корневой `AGENTS.md` добавлен из handoff-пакета; его раздел 8 указывает, что Stage 4.1 завершён в рабочем дереве со статусом PASS WITH FINDINGS. После этого Stage 4.1 и ограниченный Recipe-срез опубликованы; точный Git baseline указан в §1 этого документа. Текущие продуктовые границы Recipe приведены в §2 и в RB-1 (`OWNER_DECISIONS.md`, Часть 10).
- `docs/product/mvp.md` и `docs/development/roadmap.md` сохраняют предварительный статус, где это прямо указано; порядок доменной реализации этим closeout не пересматривался.

## 11. Отчёты и источники контекста

- Stage 4.0.1 (technology baseline): `/tmp/coffee-calendar-stage-4-0-1-technology-baseline.md`. Содержит источники и подробности Expo SDK58, SQLCipher guard, `expo-sqlite` transaction semantics, Drizzle comparison и SecureStore behavior. В случае отсутствия файла Codex должен опираться на репозиторные документы и повторно проверять актуальные версии/документацию при необходимости.
- Stage 4.1 native-проверки: `/tmp/coffee-calendar-stage-4-1-native-android.md` (вердикт PASS WITH FINDINGS; устройство, команды и exit codes, метод и результаты шести проверок §5, находки N1–N9, ограничения честности).
- Stage 4.1 cleanup harness: `/tmp/coffee-calendar-stage-4-1-harness-cleanup.md` (вердикт CLEANUP COMPLETE; удалён только `apps/mobile/native-runtime-checks.tsx`).
- Recipe migration 002 native-верификация: `/tmp/coffee-calendar-migration-002-native.md` (вердикт PASS 29/29; устройство Nothing A142, реальный upgrade v1→v2 без потери данных, этапы P1–P4; находки F1–F4 — процесс/окружение, продуктовый код не затронут; harness-артефакты удалены, `index.ts`/`package.json` восстановлены к baseline).
- BrewSession migration 003 native-верификация: `/tmp/coffee-calendar-native-003-verification-report.md` (вердикт PASS 24/24; устройство Nothing A142, этапы P1–P4: fresh v0→v3 (36 DDL stmt, SQLCipher guard 4.17.0 community), schema/constraints/triggers (4 таблицы + 4 триггера, canary recipe+session, 17/17 невалидных отклонено, 4 FK-сироты, D2 `recipe_snapshot.recipe_id` без FK), reopen (ключ не пересоздавался, 0 BEGIN/0 DDL), upgrade боевой БД v2→v3 с сохранением seed `stage-4.1-foundation`/`recipe=17`/`recipe_ingredient=7`; harness-артефакты удалены, `index.ts` восстановлен к baseline; RUN 1 FAIL'ы первого прогона — дефекты harness (не-UUID `device_id`, недостижимый assert B6), исправлены, не продуктовый код).
- Inventory migration 004 native-верификация: `/tmp/coffee-calendar-native-004-verification-report.md` (вердикт PASS 25/25; устройство Nothing A142; RUN 1 18/18 — fresh v0→v4 (45 DDL stmt, SQLCipher guard 4.17.0 community), schema/constraints/triggers, canary-партия+движение, tombstone-журнал, идемпотентность `op_id`, компенсация void; RUN 2 7/7 — reopen fresh-БД (ключ переиспользован, 0 BEGIN/0 DDL), upgrade боевой БД v3→v4 с сохранением seed `stage-4.1-foundation`/recipe=17/ingredient=7/brew_session=14; история прогонов: ранние FAIL — дефекты harness'а и stale Metro bundle, исправлены только в harness; полный diff этапа — `/tmp/coffee-calendar-inventory-004-stage.diff`).
- RB-BK1 native-верификация: `/tmp/coffee-calendar-native-bk1-verification-report.md` (вердикт PASS 26/26; устройство Nothing A142, Android 17; P1 fresh+empty backup (отдельная ячейка ключа `FRESH_KEY_ITEM`), P2 seed canary + backup + байт-детерминизм + ZIP-структура (CRC32 независимым reader'ом), P3 боевая БД read-only (seed сохранён, ключ не пересоздавался); история прогонов run1–run3: FAIL — дефекты assert'ов harness'а (кавычки/запятые в expected-литералах), продуктовый код не редактировался; run4 26/26; внешняя верификация формата `/tmp/coffee-calendar-bk1-crosscheck.cjs` (Python zipfile) — PASS; diff этапа — `/tmp/coffee-calendar-backup-bk1-stage.diff`; harness удалён, `index.ts` восстановлен к baseline).
- RB-BK2 native-верификация: `/tmp/coffee-calendar-native-bk2-verification-report.md` (вердикт PASS 14/14; устройство Nothing A142, Android 17; A1–E1: fresh init + ключ, seed canary (2 recipes/2 lots/2 sessions), native buildFullBackup (9 записей, production reader), restore round-trip 8 таблиц, trigger parity (7 DELETE-триггеров в sqlite_master), защита после restore (DELETE recipe → ABORT, tombstone OK), идемпотентность двух последовательных restore, отказы C1 CRC / C2 manifest v2 / C3 FK-сирота с нетронутой целью, D1 боевая БД (ключ не пересоздан, user_version=4), D2 read-only backup (счётчики не изменились), E1 cleanup ячеек ключей; run1 B5 FAIL — дефект harness'а (сравнение состояния после tombstone B4 с архивом), исправлен в harness, продуктовый код не редактировался; harness удалён, `index.ts` восстановлен к baseline; план этапа — `/tmp/coffee-calendar-stage-backup-bk2.md`, утверждён владельцем 2026-12-26 (Q1 вариант B, Q2 manifest-policy, Q3 состав)).
- Handoff-пакет (источник добавленных документов): `/tmp/coffee-calendar-handoff-review/coffee-calendar-handoff/`.
- Documentation closeout (этот этап): отчёт `/tmp/coffee-calendar-documentation-closeout.md`, полный diff `/tmp/coffee-calendar-documentation-closeout.diff`.
- Добавленные handoff-документы: корневой `AGENTS.md`, `docs/product/PRODUCT_BRIEF.md`, `docs/product/USER_FLOWS.md`, `docs/architecture/APPROVED_TECHNICAL_BASELINE.md`, `docs/development/CODEX_HANDOFF.md`, `docs/development/CODEX_BOOTSTRAP_PROMPT.md`, `docs/development/STAGE_4_1_FOUNDATION_SPEC.md` — скопированы из пакета дословно.

## 12. Дальнейший процесс

Lead (Hermes) — Technical Lead: контекст, планирование, технические решения, ревью, документация, Git, native-верификация. Coder (@hermes) — реализация; освобождён 2026-12-26 (распределение ролей на следующий этап — решение владельца). Использовать корневой `AGENTS.md`.

Stage 4.1 завершён со статусом PASS WITH FINDINGS и опубликован. Recipe data layer (RB-1, миграция 002) реализован 2026-12-25 и опубликован; native SQLCipher проверен на реальном устройстве (Nothing A142, upgrade v1→v2) — PASS 29/29. BrewSession data layer (RB-BS1, ограниченный срез вариант A, миграция 003) реализован 2026-12-26: Lead-ревью PASS WITH FINDINGS (наблюдения приняты/отложены), native-верификация PASS 24/24 (P1–P4), коммит `87a5515` опубликован в `origin/main`. Inventory data layer (RB-INV1, ограниченный срез, миграция 004) реализован 2026-12-26 по утверждённому владельцем плану: native-верификация PASS 25/25 (P1–P4), коммит `7c9516f` опубликован в `origin/main`. Full Backup data layer (RB-BK1, ограниченный срез 1 из 3, без миграций) реализован 2026-12-26 по утверждённому владельцем плану: native-верификация PASS 26/26 (P1–P3), коммит `fe81806` опубликован в `origin/main`. Full Restore data layer (RB-BK2, ограниченный срез 2 из 3, без миграций) реализован 2026-12-26 по утверждённому владельцем плану (вариант B — in-place транзакционный restore): native-верификация PASS 14/14 (A1–E1), коммит `0497167` опубликован в `origin/main`. Не включать в Inventory scope расход/списание (RD-B4→D-3), `stock_conflict`, себестоимость (RD-B2), UI или Equipment без отдельного решения владельца. Следующий этап реализации выбирает владелец; roadmap остаётся предварительным. Commit/push завершены (см. §1).
