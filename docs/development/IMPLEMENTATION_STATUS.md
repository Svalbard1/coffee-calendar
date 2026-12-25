# Coffee Calendar — актуальное состояние проекта

**Снимок состояния:** 2026-12-24 (documentation closeout после Stage 4.1)
**Назначение:** актуальная точка восстановления контекста для Codex и Hermes. Повторно проверять локальный Git перед каждой реализационной задачей.

**Обновление 2026-12-25:** ограниченный локальный Recipe data layer по owner-approved RB-1 реализован в рабочем дереве и прошёл независимое ревью Codex (PASS). Реализованы доменная модель и валидация, каталог методов, миграция 002 и Repository Layer; полный Jest — 138/138, Recipe-suite — 92/92. Native SQLCipher отдельно для Recipe migration не заявляется: миграционные тесты используют Node SQLite. UI и остальные домены не реализованы; `DOMAIN_MODEL.md` сохраняет статус DRAFT.

## 1. Git baseline

Подтверждённое состояние на момент documentation closeout (проверено `git status` / `git rev-parse` 2026-12-24):

- Repository: `Svalbard1/coffee-calendar` (origin: https://github.com/Svalbard1/coffee-calendar.git)
- Branch: `main`
- HEAD: `984050e9d77c9cc60811911b13fe1a4342931f9d`
- Commit: `docs: finalize local-only documentation refresh` (Stage 3C)
- Parent: `a3bd8f6e87bfaf92ad731a82f7ef3b537d70404c`
- `origin/main` совпадает с HEAD (ahead/behind 0/0).
- Staged: 0. Tracked-изменения на момент pre-check этого closeout: 0.
- Untracked на момент pre-check: **17 записей** — baseline Stage 4.1 (pnpm workspace + `apps/mobile/**`). После этого closeout добавлены 8 новых handoff-документов (раздел 11) и изменены 3 tracked-документа (`docs/decisions/OWNER_DECISIONS.md`, `README.md`, `docs/development/PROJECT_HANDOFF.md`); staged по-прежнему 0.

Stage 4.1 и этот documentation closeout **не закоммичены и не запушены**: commit/push не выполнялись (N-05). Описанное ниже — состояние рабочего дерева, а не история коммитов.

Это снимок, не замена свежему `git status`. На старте следующей задачи Hermes обязан заново проверить фактические branch/HEAD/status/remotes.

## 2. Фактическое состояние реализации

Stage 4.1 Application Foundation **реализован в рабочем дереве (не закоммичен)**. Состав по фактически присутствующим файлам:

- корень репозитория: pnpm workspace — `package.json` (`packageManager: pnpm@12.15.0`, scripts `mobile:typecheck` / `mobile:test`), `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.nvmrc` = 24.22.2, engines node `>=24.22.0 <25.0.0`;
- `apps/mobile/`: Expo SDK 58 (`expo ~58.1.5`), React Native 0.88.2, React 19.3.0, TypeScript ~6.0.3, jest-expo ~58.0.18; `app.json` — plugins `expo-dev-client` и `expo-sqlite {useSQLCipher: true}`, package `com.svalbard1.coffeecalendar`, version 1.0.0; `index.ts` регистрирует `App` (временный harness удалён, раздел 7);
- Database Layer (`src/db/`): единое соединение на жизненный цикл приложения; сериализация доступа через `SerialMutex` (строгая FIFO-очередь, `src/db/mutex.ts`); `withTransactionAsync` из expo-sqlite намеренно не используется (документированная семантика: не эксклюзивен); SQLCipher guard и probe-чтение ключа на уровне `RawSqlExecutor` (`src/db/sqlcipher-guard.ts`); классификатор ошибок (`src/db/errors.ts`, в том числе `DATABASE_KEY_MISMATCH`);
- CSPRNG (`src/db/csprng.ts`): ключ 32 байта; источник — `expo-crypto ~58.0.9`, `Crypto.getRandomBytesAsync` (по comment-метке в файле — решение владельца 2026-12-24); синхронный `getRandomBytes` запрещён из-за задокументированного fallback на `Math.random` в development;
- Key provider (`src/db/key-provider.ts`): ключ создаётся только при первом запуске новой БД, хранится в `expo-secure-store` отдельно от БД и backup;
- Migration Runner (`src/db/migrations/`): собственный runner на `PRAGMA user_version` (`runner.ts`: BEGIN IMMEDIATE...COMMIT, rollback при ошибке, запрет пропуска версий); миграции 001 (`infrastructure_meta`) и 002 (Recipe);
- Recipe data layer (RB-1): `src/domain/recipe/` (типы, каталог, UUIDv7, валидация, lifecycle), `src/repositories/recipe-repository.ts`, таблицы Recipe/ingredients; локальная реализация без UI, синхронизации, RecipeSnapshot и BrewSession;
- минимальный стартовый экран `App.tsx` (состояние инфраструктуры);
- тесты: `apps/mobile/tests/` — 9 suites, полный Jest 138/138; Recipe suites 92/92; `tsc --noEmit` чист. SQLite unit tests используют Node SQLite и не заменяют native SQLCipher-проверку;
- `apps/mobile/android/**` — сгенерирован CNG во время native-проверок, игнорируется `.gitignore` (`/android`), в git не входит; debug APK собран и установлен на устройство (native-отчёт, раздел 5).

Recipe: ограниченный локальный data layer реализован и прошёл Codex review; UI не реализован. Не реализованы Inventory, BrewSession, Equipment, Finance, Maintenance, Backup/Restore/Export. Navigation, State Management и UI Kit не выбраны (TB-8 — Open / not selected).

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
| Stage 4.1 | Application Foundation: Expo SDK 58 каркас, Database Layer + SerialMutex, Migration Runner, SecureStore key provider, SQLCipher, native-проверки на реальном устройстве | **PASS WITH FINDINGS**; рабочее дерево; отчёты — раздел 11 |
| Recipe local data layer (RB-1, 2026-12-25) | Типы и инварианты Recipe, закрытый каталог, миграция 002, локальный Repository Layer | **PASS**; независимое ревью Codex; native SQLCipher отдельно не перепроверялся |
| Documentation closeout (2026-12-24) | Handoff-документы пакета, Часть 8 в `OWNER_DECISIONS.md`, навигация в `README.md`, датированная пометка в `PROJECT_HANDOFF.md`, этот `IMPLEMENTATION_STATUS.md` | Документационная работа; не закоммичен; следующий этап не запускался |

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
- **Следующий этап владельцем не утверждён и не запускается.** Stage 4.1 завершён как проверочный этап; коммит/push результатов Stage 4.1 и этого closeout не выполнялись.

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
- После cleanup: ссылок на harness в коде нет; `tsc --noEmit` → 0; untracked вернулись к 17 записям (baseline Stage 4.1); tracked-modified 0; staged 0.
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
| Backup/Restore | CSV serialization, FK import order, cross-version compatibility, checksums, manifest extensions, atomic staging strategy | Открытые технические вопросы |
| N-20 | Privacy policy | Обязательна до публичного релиза; содержание ещё не разработано |

Дополнительно открыты (не закрывались этим closeout): детали lifecycle ключа БД (TB-6 граница: генерация/ротация, rekey, потеря ключа, iOS Keychain persistence, биометрия); adoption формата scripts `expo run:*` после CNG (находка N1 — решение владельца).

## 10. Документы с историческим/ограниченным статусом

- `docs/adr/ADR-0001-proposed-stack.md` остаётся Proposed как документ целиком. Частичное утверждение текущего client baseline (Часть 8, TB-1…TB-7; граница TB-9) записывается отдельно и не утверждает старую backend-часть ADR.
- `docs/adr/ADR-0002-local-first-data.md` остаётся Proposed как документ целиком; его старые server sync предложения не входят в текущий scope.
- `docs/architecture/overview.md` описывает старую mobile + backend модель и не должен применяться как действующая архитектура без сверки с LO-1 и новым baseline.
- `docs/architecture/ARCHITECTURE_PROPOSAL_v0.3.md` содержит исторические предложения о backup encryption и sync; применяются только совместимые с owner decisions части.
- `docs/development/PROJECT_HANDOFF.md` содержит исторические утверждения, что Stage 3C был не закоммичен и HEAD был `a3bd8f6`. Они устарели после `984050e`; датированная пометка об устаревшем Git snapshot после Stage 4.1 добавлена 2026-12-24 (documentation closeout), исторические записи сохранены. Для текущего состояния использовать этот документ.
- Корневой `AGENTS.md` добавлен из handoff-пакета; его раздел 8 обновлён в финальном closeout (2026-12-24): Stage 4.1 зафиксирован как завершённый в рабочем дереве со статусом PASS WITH FINDINGS, старая формулировка о незавершённом Stage 4.1 удалена. `AGENTS.md` отправляет за текущим состоянием в этот документ (разделы 2–7); текущий статус указан согласованно в разделе 8 `AGENTS.md`, в этом документе и в шапке `docs/development/STAGE_4_1_FOUNDATION_SPEC.md`.
- `docs/product/mvp.md` и `docs/development/roadmap.md` сохраняют предварительный статус, где это прямо указано; порядок доменной реализации этим closeout не пересматривался.

## 11. Отчёты и источники контекста

- Stage 4.0.1 (technology baseline): `/tmp/coffee-calendar-stage-4-0-1-technology-baseline.md`. Содержит источники и подробности Expo SDK58, SQLCipher guard, `expo-sqlite` transaction semantics, Drizzle comparison и SecureStore behavior. В случае отсутствия файла Codex должен опираться на репозиторные документы и повторно проверять актуальные версии/документацию при необходимости.
- Stage 4.1 native-проверки: `/tmp/coffee-calendar-stage-4-1-native-android.md` (вердикт PASS WITH FINDINGS; устройство, команды и exit codes, метод и результаты шести проверок §5, находки N1–N9, ограничения честности).
- Stage 4.1 cleanup harness: `/tmp/coffee-calendar-stage-4-1-harness-cleanup.md` (вердикт CLEANUP COMPLETE; удалён только `apps/mobile/native-runtime-checks.tsx`).
- Handoff-пакет (источник добавленных документов): `/tmp/coffee-calendar-handoff-review/coffee-calendar-handoff/`.
- Documentation closeout (этот этап): отчёт `/tmp/coffee-calendar-documentation-closeout.md`, полный diff `/tmp/coffee-calendar-documentation-closeout.diff`.
- Добавленные handoff-документы: корневой `AGENTS.md`, `docs/product/PRODUCT_BRIEF.md`, `docs/product/USER_FLOWS.md`, `docs/architecture/APPROVED_TECHNICAL_BASELINE.md`, `docs/development/CODEX_HANDOFF.md`, `docs/development/CODEX_BOOTSTRAP_PROMPT.md`, `docs/development/STAGE_4_1_FOUNDATION_SPEC.md` — скопированы из пакета дословно.

## 12. Дальнейший процесс

Codex — Technical Lead и Reviewer. Hermes/Qwen4 — основной локальный исполнитель. Использовать `docs/development/CODEX_HANDOFF.md` и корневой `AGENTS.md`.

Stage 4.1 завершён со статусом PASS WITH FINDINGS. Ограниченный локальный Recipe data layer по RB-1 реализован 2026-12-25 и прошёл независимое ревью Codex (PASS); текущая задача — коммит и push по прямой команде владельца. Не включать в Recipe scope UI, RecipeSnapshot, BrewSession или другие домены без отдельного решения владельца. Отчёт и полный diff: `/tmp/coffee-calendar-recipe-core.md` и `/tmp/coffee-calendar-recipe-core.diff`.