#!/usr/bin/env python3
"""Coffee Calendar — CI-скелет Stage 1: структурные проверки.

Запускается только стандартными средствами (Python 3 stdlib), без зависимостей
проекта (их ещё нет — см. docs/development/CI.md). Проверяет то, что уже
существует на Stage 1: структуру каталогов, обязательные документы, валидность
JSON, покрытие .gitignore, отсутствие секретов и согласованность версий N-04.

Выходной код: 0 — FAIL нет (WARN/SKIP допустимы), 1 — есть FAIL.
Никогда не выдаёт ложный PASS: непроверяемое помечается SKIP с причиной.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

PASS, FAIL, WARN, SKIP = "PASS", "FAIL", "WARN", "SKIP"
_results: list[tuple[str, str, str]] = []  # (status, check, detail)


def record(status: str, check: str, detail: str = "") -> None:
    _results.append((status, check, detail))


# --- 1. Обязательные каталоги (структура v0.2/v0.3) -------------------------
REQUIRED_DIRS = [
    "apps/mobile",
    "services/api",
    "infra/docker",
    "docs/architecture",
    "docs/review",
    "docs/decisions",
    "docs/development",
    "design/ui-ux/prototypes",
]
for d in REQUIRED_DIRS:
    p = ROOT / d
    if p.is_dir():
        record(PASS, f"каталог {d}/", "существует")
    else:
        record(FAIL, f"каталог {d}/", "ОТСУТСТВУЕТ")

# --- 2. Обязательные документы (непустые) ------------------------------------
REQUIRED_DOCS = [
    "README.md",
    "docs/decisions/OWNER_DECISIONS.md",
    "docs/review/OPEN_DECISIONS_v0.3.md",
    "docs/review/ARCHITECTURE_REVIEW_CHANGELOG.md",
    "docs/architecture/ARCHITECTURE_PROPOSAL_v0.3.md",
]
for doc in REQUIRED_DOCS:
    p = ROOT / doc
    if p.is_file() and p.stat().st_size > 0:
        record(PASS, f"документ {doc}", f"{p.stat().st_size} bytes")
    else:
        record(FAIL, f"документ {doc}", "отсутствует или пуст")

# --- 3. Валидность JSON (все *.json вне .git/node_modules) -------------------
json_count = 0
for jf in sorted(ROOT.rglob("*.json")):
    rel = jf.relative_to(ROOT)
    if any(part in {".git", "node_modules"} for part in rel.parts):
        continue
    json_count += 1
    try:
        json.loads(jf.read_text(encoding="utf-8"))
        record(PASS, f"JSON {rel}", "валиден")
    except Exception as exc:  # noqa: BLE001 — отчёт для CI
        record(FAIL, f"JSON {rel}", f"невалиден: {exc}")
if json_count == 0:
    record(SKIP, "JSON-валидация", "в проекте нет *.json файлов")

# --- 4. .gitignore: обязательные покрытия (§6 задания) -----------------------
GITIGNORE_PATTERNS = {
    ".env": [".env"],
    "секреты/ключи": ["*.pem", "*.key", "secrets/"],
    "локальные БД": ["*.db", "*.sqlite"],
    "бэкапы": ["backups/", "*.bak"],
    "node_modules": ["node_modules/"],
    "виртуальные окружения": [".venv/", "venv/"],
    "временные файлы": ["*.tmp", "tmp/"],
    "данные пользователя": ["user-data/"],
}
gi = ROOT / ".gitignore"
if gi.is_file():
    text = gi.read_text(encoding="utf-8")
    for label, patterns in GITIGNORE_PATTERNS.items():
        if any(pat in text for pat in patterns):
            record(PASS, f".gitignore: {label}", "покрыт")
        else:
            record(FAIL, f".gitignore: {label}", f"нет паттерна из {patterns}")
else:
    record(FAIL, ".gitignore", "файл отсутствует")

# --- 5. Сканирование на секреты (высокоуверенные паттерны) -------------------
# Значения НЕ печатаются — только имя файла и номер строки (§8.5 задания).
SECRET_PATTERNS = [
    ("приватный ключ PEM", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("GitHub token (ghp_)", re.compile(r"\bghp_[A-Za-z0-9]{36}\b")),
    ("GitHub OAuth (gho_gho)", re.compile(r"\bgho_[A-Za-z0-9]{36}\b")),
    ("OpenAI-стиль ключ (sk-)", re.compile(r"\bsk-[A-Za-z0-9]{20,}\b")),
    ("AWS access key (AKIA)", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Slack token (xox?)", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
]
SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "dist", "build"}
secret_hits = 0
for f in sorted(ROOT.rglob("*")):
    if not f.is_file() or any(part in SKIP_DIRS for part in f.relative_to(ROOT).parts):
        continue
    if f.suffix in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".zip", ".glb", ".db", ".sqlite"}:
        continue
    if f.stat().st_size > 1_000_000:
        continue
    try:
        content = f.read_text(encoding="utf-8", errors="ignore")
    except Exception:  # noqa: BLE001
        continue
    for label, pat in SECRET_PATTERNS:
        for m in pat.finditer(content):
            line_no = content.count("\n", 0, m.start()) + 1
            secret_hits += 1
            record(FAIL, "секретный скан", f"{f.relative_to(ROOT)}:{line_no}: {label} (значение не печатается)")
if secret_hits == 0:
    record(PASS, "секретный скан", "высокоуверенных паттернов секретов не найдено")

# --- 6. N-04: согласованность версий в v0.3-доках ----------------------------
N04_DOCS = [
    "docs/architecture/ARCHITECTURE_PROPOSAL_v0.3.md",
    "docs/review/OPEN_DECISIONS_v0.3.md",
    "docs/decisions/OWNER_DECISIONS.md",
]
for doc in N04_DOCS:
    p = ROOT / doc
    if not p.is_file():
        record(SKIP, f"N-04 {doc}", "документ отсутствует (см. проверку 2)")
        continue
    text = p.read_text(encoding="utf-8", errors="ignore")
    missing = [v for v in ("24.22", "3.14") if v not in text]
    if not missing:
        record(PASS, f"N-04 {doc}", "Node 24.22.x и Python 3.14.x присутствуют")
    else:
        record(FAIL, f"N-04 {doc}", f"нет упоминаний версий: {', '.join(missing)}")

# --- 7. YAML: валидация конфигурации -----------------------------------------
# PyYAML в системном Python 3.14 отсутствует, а устанавливать зависимости
# на Stage 1 запрещено (§9). Пока в репозитории нет YAML-файлов, нечего
# проверять; при появлении — проверка должна быть добавлена честно (не SKIP-маскировкой).
yaml_files = [f for f in sorted(ROOT.rglob("*.y*ml"))
              if not any(part in SKIP_DIRS for part in f.relative_to(ROOT).parts)]
if yaml_files:
    try:
        import yaml  # type: ignore[import-not-found]  # noqa: F401
        for yf in yaml_files:
            try:
                list(yaml.safe_load_all(yf.read_text(encoding="utf-8")))
                record(PASS, f"YAML {yf.relative_to(ROOT)}", "валиден")
            except Exception as exc:  # noqa: BLE001
                record(FAIL, f"YAML {yf.relative_to(ROOT)}", f"невалиден: {exc}")
    except ImportError:
        record(SKIP, "YAML-валидация",
               f"PyYAML недоступен в системном Python; {len(yaml_files)} YAML-файл(ов) не проверено "
               "(см. docs/development/CI.md, ограничения)")
else:
    record(SKIP, "YAML-валидация", "в репозитории нет YAML-файлов — проверять нечего")

# --- 8. Сборка/тесты приложения: физически невозможны ------------------------
record(SKIP, "сборка apps/mobile",
       "нет манифеста зависимостей (package.json) — Stage 2; ложный PASS запрещён (§7 задания)")
record(SKIP, "тесты services/api",
       "нет манифеста зависимостей (pyproject.toml) — Stage 2; ложный PASS запрещён (§7 задания)")

# --- Итог ---------------------------------------------------------------------
counts = {s: 0 for s in (PASS, FAIL, WARN, SKIP)}
for status, check, detail in _results:
    counts[status] += 1
    line = f"[{status}] {check}"
    if detail:
        line += f" — {detail}"
    print(line)
print("-" * 60)
print(f"Итого: {counts[PASS]} PASS, {counts[FAIL]} FAIL, {counts[WARN]} WARN, {counts[SKIP]} SKIP")
sys.exit(1 if counts[FAIL] else 0)
