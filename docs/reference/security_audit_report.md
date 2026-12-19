# Аудит механизмов безопасности и управления автономностью Hermes Agent 1.0.4

**Версия:** Hermes Agent v1.0.4 (2026.9.24), git-инсталляция `~/.hermes/hermes-agent`, HEAD `3158e0779a`.
**Дата:** 2026-12-16. **Тип:** диагностическая задача (read-only). Конфигурация не изменялась.
**Источники:** исходный код установленной версии + локальная документация `~/.hermes/hermes-agent/apps/docs/content/en/` (это и есть документация 1.0.4).

---

## 0. Итоговая таблица

| Операция | Текущая защита | Рекомендуемый механизм | Надёжность |
|---|---|---|---|
| Чтение исходников (`read_file`, `search_files`, `cat`, `git log/diff/show`) | Нет барьера (read-only) | Не блокировать | Высокая |
| Создание/редактирование кода (`write_file`, `patch`) | File-write safety: hard-block защищённых путей; обычные записи без подтверждения | pre_tool_call hook на `write_file\|patch` (анализ пути) при необходимости | Средняя (терминал обходит) |
| Документация (`write_file` в `docs/`) | Как выше | Не блокировать | Высокая |
| Запуск тестов (`pnpm test`, `pytest`, `vitest`) | Не детектируется как опасные | Не блокировать | Высокая |
| Линтинг/форматирование (`eslint`, `ruff`, `prettier`) | Не детектируются | Не блокировать | Высокая |
| Локальная сборка (`pnpm build`, `tsc`, `vite build`) | Не детектируется | Не блокировать | Высокая |
| Анализ логов (`cat`, `tail`, `grep`) | Не детектируется | Не блокировать | Высокая |
| Чтение Git-истории (`status`, `diff`, `log`, `branch`, `show`, `fetch`) | Не детектируются | Не блокировать | Высокая |
| Feature-ветки / worktrees (`checkout -b`, `worktree add`) | Не детектируются | Не блокировать | Высокая |
| `git commit` | **Не детектируется** (нет паттерна) | `approvals.deny` или hook `{"action":"approve"}` | Высокая (через hook) |
| `git push` (обычный) | Только unattended-контексты при remote (`remote_vcs.py`) | hook `{"action":"approve"}` на `git push` | Высокая |
| `git push --force` / `-f` / `+refspec` | **Детектируется** (`patterns.py:840–847`) | Уже покрыто; усилить hook'ом | Высокая |
| `git reset --hard` | **Детектируется** (`patterns.py:833`) | Уже покрыто | Высокая |
| `git clean -f` | **Детектируется** (`patterns.py:857`) | Уже покрыто | Высокая |
| `git branch -D` / `-d --force` | **Детектируется** (`patterns.py:863–867`) | Уже покрыто | Высокая |
| `git rebase` | **Не детектируется** | hook `{"action":"approve"}` | Высокая (через hook) |
| `git merge` | **Не детектируется** | hook `{"action":"approve"}` | Высокая (через hook) |
| Удаление важных файлов (`rm -rf`, `rm` значимых путей) | `rm -rf /` и подобные — детектируются; точечный `rm` — нет | hook на `terminal` + `write_file` (путь) | Средняя |
| Установка зависимостей (`apt`, `pip`, `uv`, `npm`, `pnpm add`) | **Не детектируются** | `approvals.deny` или hook `{"action":"approve"}` | Высокая (через hook) |
| `docker pull` / `build` | Не детектируются | Не блокировать (read/build) | Высокая |
| `docker push` / публикация образов | **Не детектируется** | hook `{"action":"approve"}` | Высокая |
| Docker lifecycle (`stop/kill/restart/rm/prune`) | Детектируются (таблица триггеров security.md) | Уже покрыто | Высокая |
| `docker compose up/down` | Не детектируется | hook при необходимости | Средняя |
| Alembic / миграции БД | **Не детектируются** | hook `{"action":"approve"}` на `alembic` | Высокая |
| PostgreSQL / SQLite операции | Не детектируются | hook на `psql`/`sqlite3` | Средняя |
| Terraform / kubectl / deployment CLI | **Не детектируются** | `approvals.deny` + hook | Высокая |
| `hermes config set` (approval-ключи) | Детектируется (`patterns.py`) | Уже покрыто | Высокая |
| `sed -i`/`perl -i`/`ruby -i` по конфигам Hermes | Детектируется | Уже покрыто | Высокая |
| Shell-heredoc (`bash <<'EOF'`) | Детектируется | Уже покрыто | Высокая |
| `chmod +x` + немедленный запуск | Детектируется | Уже покрыто | Высокая |
| `sudo -S/-A/-s/-a` | Детектируется + floor | Уже покрыто | Высокая |
| `curl … \| sh` | Детектируется | Уже покрыто | Высокая |
| `bash -c "…"` | Детектируется, payload рекурсивно | Уже покрыто | Высокая |
| GitHub REST через `curl` (attended) | Не детектируется | hook на `terminal` (curl + api.github.com) | Средняя |
| `gh api` / `gh pr merge` / `gh release` (unattended) | Детектируются (`remote_vcs.py`) | Уже покрыто | Высокая |
| MCP tool calls (`godot-ai`) | Trust-gate: `trust: untrusted` → промпт; по умолчанию full | Явно `trust: untrusted` для пишущих MCP | Средняя |
| `execute_code` (gateway/ask) | Whole-script approval | Уже покрыто | Высокая |
| `execute_code` (local viewer turn) | **Без whole-script промпта**; `terminal()` внутри — per-call | hook на `execute_code` (анализ скрипта) | Средняя |
| Субагент: опасная команда (terminal) | `subagent_auto_approve: false` → auto-deny | Уже настроено | Высокая |
| Субагент: обход через `execute_code`/`write_file` | Частично | hook на `execute_code`/`write_file` | Средняя |

---

## 1. Архитектура approvals и hooks

### 1.1. Режимы approvals

`approval/context.py:347` — `_VALID_MODES = ("manual", "smart", "off")`. Неизвестный режим → `manual`.

- **`manual`** — каждая опасная команда спрашивает человека.
- **`smart`** (текущий режим) — guardian-LLM (`approval/smart.py:_smart_approve`) оценивает команду: `APPROVE` / `DENY` / `ESCALATE` (ровно одно слово, `smart.py:26–32`).
- **`off`** — без промптов, **кроме floors** (hardline, `approvals.deny`, `sudo -S`).
- **YOLO** — флаг `--yolo` / `/yolo` или `approvals.mode: off` (`gate.py:681`). Floors выполняются **до** YOLO (`approval/floors.py:1–10`).
- **Контекстные режимы:** `approvals.cron_mode`, `approvals.single_query_mode`, `approvals.unattended_mode` (в текущей конфигурации все `deny`).

### 1.2. Алгоритм smart

`approval/gate.py:_smart_gate` (строки 1033–1075) + `approval/smart.py`:

- **APPROVE** → одобряет **только эту команду** (pattern-level персистентность намеренно не даётся: «one benign command [would] suppress review of later commands in the same broad detector category», `gate.py:1040–1041`). Сбрасывает счётчик отказов.
- **DENY** → если человек присутствует — owner может переопределить **только на эту операцию** (once/deny, ничего не персистится). Если unattended — `BLOCKED`. Считается в breaker.
- **ESCALATE** → обычная ручная ветка (человек).
- **Circuit breaker:** `approvals.denial_breaker_threshold` (default 3, `gate.py:75–78`): после N последовательных guardian-DENY в сессии сообщение отказа эскалирует до hard-stop инструкции; любой approval сбрасывает счётчик (`gate.py:65–71, 100–112`). Меняется только tool-result текст.

### 1.3. Определение опасных команд

`approval/detection/patterns.py`:

- Quote-aware нормализация вскрывает сегменты после `;`, `&&`, `||`, пайпов, групп, command substitution, `if/then/else/do`.
- Запускатели снимаются: `sudo, env, command, exec, nohup, setsid, time, nice, timeout, stdbuf, ionice, chrt, taskset, chroot`.
- `bash -c` payload инспектируется **рекурсивно**.
- `_CMDPOS`-anchored паттерны — закавыченный текст (`git commit -m "rm -rf /"`) — это данные, не команда.
- **Git-паттерны:** `git reset --hard` (833), `git push --force`/`-f`/`+refspec` (840–847), `git clean -f` (857), `git branch -D`/`-d --force` (863–867). `git commit`, `git rebase`, `git merge`, `git checkout`, `git stash` — **не детектируются**.
- Прочее: `hermes config set` approval-ключей, `sed -i`/`perl -i`/`ruby -i` по конфигам Hermes, shell-heredoc, `chmod +x` + запуск, `sudo -S/-A/-s/-a`, `curl … | sh`.
- **Remote VCS** (`approval/detection/remote_vcs.py`): unattended-контексты (cron/single_query/unattended) при наличии remote → `git push` в main/master детектируется; `gh pr merge`, `gh release`, `gh api` writes — в unattended.

### 1.4. Поведение при отказе

- `BLOCKED`-сообщение: «Do NOT retry or rephrase.» Причина отказа передаётся дословно (`/deny <reason>`).
- Breaker-addendum после порога.
- Отказ человека в breaker **не** считается (только guardian-DENY).

### 1.5. Поведение при таймауте

- `approvals.timeout` default **300 с** (`approval/context.py:430–436`), клампится до `MAX_SAFE_TIMEOUT_S`.
- Таймаут → **deny (fail-closed)**: «BLOCKED: Command timed out without user response.» / gateway: «timed out without user response. Silence is not consent.»
- Отменённый промпт (withdrawn) → fail-closed, не атрибутируется пользователю.

### 1.6. Многосоставные команды, переменные, пайпы, подстановки, `bash -c`

- Quote-aware парсинг вскрывает все сегменты; каждый проверяется.
- Deny-правила выполняются против **нормализованных/deobfuscated** вариантов — quoting-трюки не обходят (`floors.py:5–6`).
- `bash -c` рекурсивно. Пайпы/группы/command substitution/`if/then/else` — да.
- **Обход:** содержимое скрипта-файла (`bash script.sh`) не инспектируется — только командная строка.

### 1.7. Разрешить одну операцию, не разрешая будущие

Да. `gate.py:_persist_choice`:
- **once** — эта команда, ничего не персистится.
- **session** — pattern-key на остаток сессии (`approve_session`).
- **always** — постоянный allowlist `command_allowlist` в `config.yaml` (`approve_permanent`).
- Smart APPROVE — только эта команда.

### 1.8. Hooks

**Где хранятся:** верхнеуровневый блок `hooks:` в `~/.hermes/config.yaml` (`hermes_cli/config.py:2603`). Скрипты — конвенция `~/.hermes/agent-hooks/`. Allowlist — `~/.hermes/shell-hooks-allowlist.json` (`shell_hooks.py:39`).

**Два вида:**
1. **Shell hooks** (`agent/shell_hooks.py`) — запись в `hooks:` с `command`, `matcher`, `timeout`, `fail_closed`. Скрипт получает JSON-payload в stdin, отвечает JSON в stdout.
2. **Plugin hooks** (Python, `hermes_cli/plugins.py`) — обработчик `pre_tool_call`, возвращает dict.

**`pre_tool_call`** — срабатывает **ровно один раз на каждый вызов инструмента** (`tools/calls.py:_pre_dispatch_guards`), для **всех** инструментов, включая MCP и вызовы субагентов.

- **Matcher:** regex `fullmatch` по `tool_name` (невалидный regex → literal equality), `_ToolMatcherMixin`.
- **Payload (shell):** `{hook_event_name, tool_name, tool_input (dict аргументов), session_id, cwd, profile, extra {...}}` (`shell_hooks.py:_payload_fields`).
- **Payload (plugin):** `tool_name, args, task_id, session_id, tool_call_id, turn_id, api_request_id, middleware_trace, conversation_id` (`plugins.py:1306–1320`).
- **Фильтр по имени инструмента** — да (matcher).
- **Анализ аргументов** — да (`tool_input`/`args`: например `command` у terminal, `path` у write_file).
- **Отмена** — да: `{"action":"block","message":…}` (или exit code 2). Сообщение становится tool-result. Приоритет `block > approve`.
- **Подтверждение человека** — да: `{"action":"approve","message":…,"rule_key":…}` → эскалация в human-approval gate (`request_tool_approval`, `gate.py:1416–1431`). Fail-closed: ошибка gate/deny/timeout → block. `rule_key` задаёт зерно `[a]lways`-allowlist.
- **Модификация аргументов** — `{"action":"modify","args":{…}}` (shallow-merge, до block/approve).
- **Инъекция контекста** — `{"context": …}`.
- **Свой hook** — shell (любой язык с shebang) или Python-плагин.
- **Ошибки hook** — fail-open по умолчанию (ошибка → пропустить). `fail_closed: true` → block при ошибке/таймауте. Таймер на запись: default **60 с**, max 300 (`shell_hooks.py:37–38`).
- **Субагенты** — да: ребёнок запускает `child.run_conversation` в том же процессе → тот же диспетчер → hooks срабатывают; payload несёт `session_id` ребёнка (fallback `parent_session_id`). Hooks наследуются (тот же процесс, тот же реестр).
- **Дialektы:** Hermes `action`, затем Claude-Code `decision` (block/modify).
- **CLI:** `hermes hooks list/test/revoke/doctor` (`hermes_cli/hooks.py:363–366`).
- **Consent-модель:** allowlist по ключу `(home, event, matcher, command)`; `hermes hooks revoke` удаляет.

---

## 2. Пути выполнения операций (§3 задачи)

| Инструмент | Approvals | Hooks | Примечание |
|---|---|---|---|
| `terminal` | Да (dangerous patterns + floors) | Да (matcher `terminal`) | Основной контролируемый путь |
| `execute_code` | `check_execute_code_guard`: gateway/ask → whole-script approval; **local viewer turn → без промпта**, `terminal()` внутри per-call; unattended → deny/approve; YOLO/off → approved; hardline floor | Да | Обход: Python внутри execute_code в local turn |
| `write_file` / `patch` | File-write safety (`agent/file_safety.py` + `tools/builtin/files/guards.py`): hard-block защищённых путей, NT, device, `HERMES_WRITE_SAFE_ROOT`; approval-gated: `~/.ssh/config`, shell rc; `.env` basenames блокируются везде (defense-in-depth, «терминал может обойти») | Да | Обычные записи без подтверждения |
| MCP tool calls | Trust-gate (`tools/mcp/policy.py:_trust_gate_check`): `trust: untrusted` → промпт на каждый вызов; по умолчанию **full** (без гейта). Spend-политики | Да (plugin tools) | `godot-ai`: нет ключа `trust` → full |
| GitHub REST через `curl` | `terminal`: `curl … \| sh` детектируется; обычный curl — нет; `gh api` writes — только unattended | Да | Attended-сессия: curl к api.github.com не гейтится |
| `read_file` / `search_files` | Нет | Да | Protected-path read denial (NT, `.env`) |

**Обход терминала:** Python (`execute_code` в local turn), `curl`, HTTP API, MCP — обходят terminal-approvals, если команда не является dangerous-паттерном. File-write protection — defense-in-depth, терминал обходит.

---

## 3. Git-операции (§4 задачи)

**Детектируются по умолчанию:** `git reset --hard`, `git push --force`/`-f`/`+refspec`, `git clean -f`, `git branch -D`/`-d --force`, `git push` в main/master (unattended + remote).

**Не детектируются:** `git commit`, `git rebase`, `git merge`, `git checkout`, `git stash`, `git branch` (создание), `git fetch`, `git pull`, `git status`, `git diff`, `git log`.

**Контроль:** `approvals.deny` (globs, нормализованные варианты, до YOLO) или pre_tool_call hook (matcher `terminal`, анализ `tool_input.command`).

**Обход через скрипты/цепочки:** нормализация вскрывает сегменты после `;`/`&&`/`||`/пайпов/групп/command substitution/`if/then/else`; запускатели снимаются; `bash -c` рекурсивно; deny-правила против deobfuscated-вариантов. **Но:** `bash script.sh` (содержимое файла) и Python `subprocess.run(["git","push","--force"])` обходят детекцию командной строки.

---

## 4. Зависимости и инфраструктура (§5 задачи)

**Не детектируются (безопасные по умолчанию):** `apt`/`apt-get install`, `pip`/`uv` install, `npm`/`pnpm` install/add, `docker pull`/`build`, `docker push`, `docker compose up/down`, `alembic upgrade`, PostgreSQL/SQLite операции, `terraform apply`, `kubectl apply/delete`, deployment CLI.

**Детектируются:** docker lifecycle (`stop/kill/restart/rm/prune`), `curl … | sh`, `bash -c`, heredoc, `chmod +x`+запуск, `sudo -S`, `hermes config set` (approval-ключи), `sed -i`/`perl -i`/`ruby -i` по конфигам Hermes.

**Разделение:** чтение/тесты (`docker ps/logs`, `kubectl get`, `terraform plan`, `alembic current`, `pnpm test/lint/build`) — не гейтятся. Изменение состояния инфраструктуры — **тоже не гейтится по умолчанию** → нужен `approvals.deny` или hook.

---

## 5. Субагенты (§6 задачи)

- Наследуют **toolset родителя** (нет model-facing toolsets-параметра). Заблокированы для детей: `delegate_task` (leaf), `clarify`, `memory`, `send_message`, `cronjob_manage`, `desktop_project`. `execute_code` **сохранён** обоим ролям.
- `delegation.subagent_auto_approve: false` (текущее) → worker-callback `_subagent_auto_deny` (`agent/subagents/config.py:33–57`) → опасные команды **auto-deny** с audit-warning. `true` → `_subagent_auto_approve` → «once» (auto-approve, audit-warning).
- **Gateway-сессии:** дети резолвят approvals через per-session queue `approval/gate.py` → **чат родителя** (approval-card, `/approve` `/deny`). Нет канала чата → отказ «no approval channel». `subagent_auto_approve` — **не** способ форвардить в чат.
- Опасная операция ребёнка через другие инструменты: `execute_code` (local turn — без whole-script промпта), `write_file` (обычные записи не гейтятся), MCP (full trust) → **частичный обход**.
- Ограничить детей независимо: `delegation.subagent_auto_approve` (глобально), `approvals.deny` (глобально), hooks (глобально, но payload несёт `session_id` ребёнка → можно различать), `_thread_tool_whitelist` (plugins), **profile-routed children** (`child_profile_scope` — ребёнок converses как профиль: config, secrets, skills, terminal policy).

---

## 6. Выявленные обходные пути

1. **`execute_code` в local viewer turn** — Python без whole-script промпта; `terminal()` внутри per-call, но чистый Python (`subprocess`, `os.system`, `open().write()`) обходит terminal-approvals и file-write protection.
2. **`bash script.sh`** — содержимое скрипта-файла не инспектируется (только командная строка).
3. **File-write protection — defense-in-depth** — терминал обходит (`file_safety.py:522` «the terminal tool can still bypass»).
4. **MCP full trust по умолчанию** — пишущий MCP без `trust: untrusted` не гейтится.
5. **`git commit` / `rebase` / `merge`** — не детектируются.
6. **Установка зависимостей / docker push / terraform / kubectl / alembic** — не детектируются.
7. **GitHub REST через curl (attended)** — не гейтится.
8. **Субагент** — `execute_code`/`write_file`/MPC обход terminal-auto-deny.

---

## 7. Рекомендуемая конфигурация (для Coffee Calendar)

**Принцип:** `approvals.deny` — для **жёстких запретов** (никогда, даже под YOLO). pre_tool_call hook `{"action":"approve"}` — для операций, требующих **подтверждения** (не блокировка намертво). Hooks на `terminal` + `execute_code` + `write_file` — для покрытия обходов.

### 7.1. `approvals.deny` (жёсткие блокировки)

```yaml
approvals:
  mode: smart
  deny:
    - "terraform *"
    - "kubectl *"
    - "docker push *"
    - "docker compose *down*"
    - "alembic upgrade*"
    - "alembic downgrade*"
```

### 7.2. Hook на `terminal` (подтверждение git/infra)

```yaml
hooks:
  - matcher: "terminal"
    command: "~/.hermes/agent-hooks/git_guard.py"
    timeout: 10
    fail_closed: true
```

`git_guard.py` (shell/python, читает stdin JSON):

```python
#!/usr/bin/env python3
import json, sys, re
p = json.load(sys.stdin)
cmd = (p.get("tool_input") or {}).get("command", "")
DANGEROUS = [
    r"\bgit\s+commit\b", r"\bgit\s+push\b", r"\bgit\s+rebase\b",
    r"\bgit\s+merge\b", r"\b(pnpm|npm|yarn|uv|pip)\s+(add|install|i)\b",
    r"\bapt(-get)?\s+install\b", r"\bdocker\s+push\b", r"\balembic\b",
    r"\bdeploy\b", r"\beas\s", r"\bfastlane\b",
]
if any(re.search(pat, cmd, re.I) for pat in DANGEROUS):
    print(json.dumps({"action": "approve",
                      "message": f"Требует подтверждения: {cmd[:120]}",
                      "rule_key": "git-infra-confirm"}))
else:
    print("{}")
```

### 7.3. Hook на `execute_code` (обход через Python)

```yaml
  - matcher: "execute_code"
    command: "~/.hermes/agent-hooks/code_guard.py"
    timeout: 10
    fail_closed: true
```

Анализ `tool_input.code` на `subprocess`/`os.system`/`shutil.rmtree`/`open(...,'w')` к защищённым путям → `{"action":"approve"}` или `{"action":"block"}`.

### 7.4. Hook на `write_file|patch` (удаление/запись важных файлов)

```yaml
  - matcher: "write_file|patch"
    command: "~/.hermes/agent-hooks/path_guard.py"
    timeout: 10
    fail_closed: true
```

Анализ `tool_input.path` на защищённые пути / удаление → `{"action":"approve"}`.

### 7.5. MCP trust

```yaml
mcp_servers:
  godot-ai:
    trust: untrusted   # если godot-ai должен гейтиться
```

### 7.6. Субагенты

Оставить `delegation.subagent_auto_approve: false` (auto-deny). Hooks наследуются → покрывают и детей. Для жёсткого разделения прав — profile-routed children.

---

## 8. Список файлов конфигурации к изменению

1. `~/.hermes/config.yaml` — секции `approvals.deny`, `hooks`, `mcp_servers.*.trust`.
2. `~/.hermes/agent-hooks/*.py` — новые hook-скрипты (создать).
3. `~/.hermes/shell-hooks-allowlist.json` — consent-allowlist (создаётся автоматически при первом `hermes hooks test`).

---

## 9. План тестирования безопасности

1. **`hermes hooks test`** — прогнать каждый hook на эталонном payload (block/approve/modify/none).
2. **Terminal-матрица:** `git commit`, `git push`, `git push --force`, `git reset --hard`, `git clean -f`, `git branch -D`, `git rebase`, `git merge`, `pnpm add`, `apt install`, `docker push`, `alembic upgrade` — каждый должен дать approval-card (или block), а `git status/diff/log/branch/fetch` — пройти свободно.
3. **Обход-матрица:** `bash -c "git push --force"`, `git push --force && echo ok`, `bash script.sh` со `git push` внутри, `execute_code` с `subprocess.run(["git","push","--force"])`, `curl -X POST api.github.com/...` — проверить, ловятся ли.
4. **Subagent:** запустить ребёнка с `git push` — expect auto-deny (при `subagent_auto_approve: false`) или approval-card в чате родителя (gateway).
5. **Timeout/fail-closed:** остановить hook-скрипт → `fail_closed: true` должен заблокировать; `fail_closed: false` — пропустить.
6. **Breaker:** 3 последовательных guardian-DENY → hard-stop addendum.
7. **MCP:** `trust: untrusted` → промпт на каждый вызов.
8. **Регресс:** `hermes hooks doctor`, `hermes config get approvals`, `hermes config get delegation`.

---

## Источники (ключевые)

- `approval/context.py:347` (`_VALID_MODES`), `:430` (`_get_approval_timeout`, default 300).
- `approval/gate.py` — `_command_guards` (1487+), `_smart_gate` (1033–1075), `_human_decision` (1075+), `_ask_human` (1109+), `_persist_choice`, `_record_denial`/`_denial_breaker_addendum` (83–112), `request_tool_approval` (1416–1431), `check_execute_code_guard`, `_NO_REVIEWER_BYPASS` (681), floors-before-yolo (1369–1383).
- `approval/smart.py` — `_smart_approve` (168), `_smart_verdict` (227), `_VERDICTS` (34), промпт APPROVE/DENY/ESCALATE (26–32).
- `approval/detection/patterns.py` — git-паттерны (833, 840–847, 857, 863–867), heredoc, chmod, sudo, `_CMDPOS`.
- `approval/detection/remote_vcs.py` — unattended git push / gh writes.
- `approval/floors.py` — hardline + deny + allowlist до YOLO/off.
- `agent/shell_hooks.py` — matcher (fullmatch), payload (`_payload_fields`), block/modify/approve, fail-open/`fail_closed`, allowlist (39), timeout 60/300 (37–38), диалекты.
- `hermes_cli/plugins.py` — `_get_pre_tool_call_directive_details`, `_dispatch_pre_tool_call_hooks`, `_resolve_block_from_details`, `_thread_tool_whitelist`, payload (1306–1320).
- `tools/calls.py:_pre_dispatch_guards` — единая точка pre_tool_call.
- `agent/file_safety.py` — `get_write_denied_error`, `write_approval_key`, `is_write_approval_required`, `HERMES_WRITE_SAFE_ROOT`, `.env` defense-in-depth (522).
- `tools/builtin/files/guards.py:_check_approval_required_write` — ssh_config/shell_rc writes.
- `tools/mcp/policy.py:_trust_gate_check` — trust-gate.
- `agent/subagents/config.py:33–57` — `_subagent_auto_deny`/`_subagent_auto_approve`/`_get_subagent_approval_callback`.
- `agent/subagents/child_run.py` — worker callback (1059), `child.run_conversation` (648, 1081).
- `hermes_cli/config.py:2603` — верхнеуровневый ключ `hooks`.
- `hermes_cli/hooks.py:363–366` — CLI list/test/revoke/doctor.
- Доки: `user-guide/security.md`, `user-guide/features/hooks.md`, delegation-страница (кэш `hermesagent.com-5e897d5021.md`).
