#!/usr/bin/env python3
"""Юнит-тесты барьера project_guard.py (§8 задания: тесты ДО применения).

Тестируют хук синтетическими payload'ами — НИ ОДНА команда не исполняется,
проверяется только вердикт барьера. Запуск:
    python3 scripts/ci/test_guard.py
Переопределение пути к хуку: GUARD_SCRIPT=/path/to/project_guard.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

GUARD = os.environ.get(
    "GUARD_SCRIPT",
    str(Path.home() / ".hermes" / "agent-hooks" / "project_guard.py"),
)
PROJECT = "/home/svalbard/Coffee-Calendar"


def run_guard(tool_name: str, tool_input: dict | None = None, cwd: str | None = None) -> dict:
    """Запускает хук с синтетическим payload; возвращает распарсенный вердикт.

    Пустой stdout (разрешение) → {"action": "allow"}.
    """
    payload = {"hook_event_name": "pre_tool_call", "tool_name": tool_name,
               "tool_input": tool_input or {}, "session_id": "test", "cwd": cwd}
    proc = subprocess.run(
        [sys.executable, GUARD], input=json.dumps(payload),
        capture_output=True, text=True, timeout=15,
    )
    if proc.returncode != 0:
        raise AssertionError(f"хук упал (exit {proc.returncode}): {proc.stderr[:300]}")
    out = proc.stdout.strip()
    if not out:
        return {"action": "allow"}
    return json.loads(out)


class TestBarrierAGit(unittest.TestCase):
    def test_git_status_allowed(self):
        self.assertEqual(run_guard("terminal", {"command": "git status --short"})["action"], "allow")

    def test_git_log_allowed(self):
        self.assertEqual(run_guard("terminal", {"command": "git log --oneline -5"})["action"], "allow")

    def test_git_commit_asks(self):
        v = run_guard("terminal", {"command": "git commit -m 'test'"})
        self.assertEqual(v["action"], "approve")
        self.assertIn("подтверждения", v.get("message", ""))

    def test_git_push_asks(self):
        self.assertEqual(run_guard("terminal", {"command": "git push origin main"})["action"], "approve")

    def test_git_merge_rebase_reset_asks(self):
        for cmd in ("git merge feature", "git rebase main", "git reset --hard HEAD~1"):
            self.assertEqual(run_guard("terminal", {"command": cmd})["action"], "approve", cmd)

    def test_git_branch_delete_asks(self):
        self.assertEqual(run_guard("terminal", {"command": "git branch -D old-branch"})["action"], "approve")

    def test_git_branch_list_allowed(self):
        self.assertEqual(run_guard("terminal", {"command": "git branch -a"})["action"], "allow")


class TestBarrierBSystem(unittest.TestCase):
    def test_sudo_asks(self):
        self.assertEqual(run_guard("terminal", {"command": "sudo systemctl restart x"})["action"], "approve")

    def test_package_install_asks(self):
        self.assertEqual(run_guard("terminal", {"command": "sudo apt install nginx"})["action"], "approve")
        self.assertEqual(run_guard("terminal", {"command": "apt-get remove foo"})["action"], "approve")

    def test_docker_deploy_asks(self):
        self.assertEqual(run_guard("terminal", {"command": "docker compose up -d"})["action"], "approve")

    def test_normal_commands_allowed(self):
        for cmd in ("ls -la", "python3 --version", "cat README.md", "pnpm install"):
            self.assertEqual(run_guard("terminal", {"command": cmd})["action"], "allow", cmd)


class TestBarrierCFiles(unittest.TestCase):
    def test_env_write_asks(self):
        v = run_guard("write_file", {"path": PROJECT + "/.env", "content": "x"})
        self.assertEqual(v["action"], "approve")

    def test_key_write_asks(self):
        self.assertEqual(run_guard("write_file", {"path": "/tmp/server.key", "content": "x"})["action"], "approve")

    def test_out_of_project_write_asks_when_cwd_in_project(self):
        v = run_guard("write_file", {"path": "/home/svalbard/other-project/x.txt", "content": "x"},
                      cwd=PROJECT)
        self.assertEqual(v["action"], "approve")

    def test_inside_project_write_allowed(self):
        v = run_guard("write_file", {"path": PROJECT + "/docs/development/CI.md", "content": "x"},
                      cwd=PROJECT)
        self.assertEqual(v["action"], "allow")

    def test_out_of_project_write_allowed_when_cwd_elsewhere(self):
        # барьер корня действует только внутри сессии проекта (иначе сломал бы
        # работу агента над другими проектами)
        v = run_guard("write_file", {"path": "/home/svalbard/other-project/x.txt", "content": "x"},
                      cwd="/home/svalbard/gryaznylka")
        self.assertEqual(v["action"], "allow")

    def test_recursive_rm_outside_asks(self):
        self.assertEqual(run_guard("terminal", {"command": "rm -rf /home/svalbard/important"})["action"], "approve")

    def test_recursive_rm_tmp_allowed(self):
        self.assertEqual(run_guard("terminal", {"command": "rm -rf /tmp/stage1-test"})["action"], "allow")

    def test_recursive_rm_project_allowed(self):
        self.assertEqual(run_guard("terminal", {"command": "rm -rf " + PROJECT + "/tmp-test"})["action"], "allow")

    def test_local_db_write_asks(self):
        self.assertEqual(run_guard("write_file", {"path": PROJECT + "/data/user.sqlite", "content": "x"})["action"], "approve")


class TestExecuteCodeAndOthers(unittest.TestCase):
    def test_execute_code_with_git_commit_asks(self):
        v = run_guard("execute_code", {"code": "os.system('git commit -m x')"})
        self.assertEqual(v["action"], "approve")

    def test_execute_code_clean_allowed(self):
        self.assertEqual(run_guard("execute_code", {"code": "print(1+1)"})["action"], "allow")

    def test_mcp_tool_allowed_stage1(self):
        # на Stage 1 MCP не фильтруется (фиксируется как остаточный риск)
        self.assertEqual(run_guard("mcp__github__create_repo", {"name": "x"})["action"], "allow")

    def test_malformed_payload_fail_open(self):
        # хук не должен падать на битом payload — fail-open + лог ошибки
        proc = subprocess.run([sys.executable, GUARD], input="not json{{{",
                              capture_output=True, text=True, timeout=15)
        self.assertEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
