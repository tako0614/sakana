"""Run a V3 candidate rebuild under systemd and publish a bounded status document."""
import json
import os
import re
import selectors
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path


def open_readonly(path):
    connection = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
    connection.execute("PRAGMA query_only=ON")
    return connection


class Rebuild:
    def __init__(self, config_path):
        self.config = json.loads(config_path.read_text())
        self.root = config_path.parent
        self.candidate = Path(self.config["candidate"])
        self.ledger = Path(str(self.candidate) + ".ledger.sqlite")
        self.status = {
            "guildId": self.config["guild"],
            "phase": "rebuilding",
            "windows": 0,
            "messages": 0,
            "episodes": 0,
            "claims": 0,
            "articles": 0,
            "expectedMessages": self.config["expectedMessages"],
            "spentUsd": 0,
            "budgetUsd": self.config["budgetUsd"],
        }
        self.last_write = 0.0

    def recover_progress(self):
        if not self.candidate.exists():
            return
        with closing(open_readonly(self.candidate)) as candidate:
            if not candidate.execute("SELECT 1 FROM sqlite_master WHERE name='v3_jobs'").fetchone():
                return
            row = candidate.execute(
                "SELECT COUNT(*), COALESCE(SUM(episodes),0), COALESCE(SUM(claims),0), "
                "COALESCE(SUM(articles),0) FROM v3_jobs WHERE guild_id=?", (self.config["guild"],)
            ).fetchone()
            self.status.update(zip(("windows", "episodes", "claims", "articles"), row))
            cursors = candidate.execute(
                "SELECT channel_id,last_ms,last_id FROM cursors WHERE guild_id=?", (self.config["guild"],)
            ).fetchall()
        with closing(open_readonly(self.config["archive"])) as archive:
            self.status["messages"] = sum(
                archive.execute(
                    "SELECT COUNT(*) FROM messages WHERE guild_id=? AND channel_id=? "
                    "AND deleted=0 AND is_bot=0 AND (created_at,message_id)<=(?,?)",
                    (self.config["guild"], channel, at, message),
                ).fetchone()[0]
                for channel, at, message in cursors
            )

    def write(self, phase=None, error=None):
        if phase:
            self.status["phase"] = phase
            self.status.pop("error", None)
        if error:
            self.status["error"] = error
        if self.ledger.exists():
            with closing(open_readonly(self.ledger)) as ledger:
                if ledger.execute("SELECT 1 FROM sqlite_master WHERE name='ai_model_calls'").fetchone():
                    self.status["spentUsd"] = round(ledger.execute(
                        "SELECT COALESCE(SUM(COALESCE(reported_usd,0)+COALESCE(estimated_usd,0)),0) "
                        "FROM ai_model_calls WHERE guild_id=? AND role='memory-v3-editor'", (self.config["guild"],)
                    ).fetchone()[0], 6)
        self.status["updatedAt"] = int(time.time() * 1000)
        fd, name = tempfile.mkstemp(prefix=".status-", dir=self.root)
        try:
            with os.fdopen(fd, "w") as output:
                json.dump(self.status, output, ensure_ascii=False)
            os.replace(name, self.root / "status.json")
        finally:
            Path(name).unlink(missing_ok=True)
        self.last_write = time.monotonic()

    def run_cli(self, operation, *flags):
        release = Path(self.config["release"])
        command = [
            "/usr/bin/node", "--import", str(release / "node_modules/tsx/dist/loader.mjs"),
            str(release / "scripts/memory-v3.ts"), operation,
            "--guild", self.config["guild"], "--archive", self.config["archive"],
            "--visibility-from", self.config["policy"], "--db", str(self.candidate),
            "--until", self.config["cutoff"], *flags,
        ]
        progress = 0
        latest = {}
        diagnostic = ""
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as job:
            with selectors.DefaultSelector() as signals:
                signals.register(job.stdout, selectors.EVENT_READ)
                pending = b""
                while True:
                    if not signals.select(timeout=15):
                        self.write()
                        continue
                    received = os.read(job.stdout.fileno(), 65536)
                    if not received:
                        break
                    lines = (pending + received).split(b"\n")
                    pending = lines.pop()
                    for raw in lines:
                        line = raw.decode(errors="replace")
                        try:
                            value = json.loads(line)
                        except ValueError:
                            if line and not line.startswith("(node:"):
                                diagnostic = line
                            continue
                        if not isinstance(value, dict):
                            continue
                        latest = value
                        if operation == "rebuild" and "window" in value and not value.get("cached"):
                            self.status["windows"] += 1
                            for key in ("messages", "episodes", "claims", "articles"):
                                self.status[key] += value.get(key, 0)
                            progress += 1
                            print(json.dumps({"window": self.status["windows"], "messages": self.status["messages"],
                                              "spentUsd": value.get("spentUsd")}), flush=True)
                            self.write()
                    if time.monotonic() - self.last_write >= 20:
                        self.write()
            return job.wait(), latest, progress, diagnostic

    def build(self):
        retries = 0
        while True:
            self.write("rebuilding")
            flags = ["--model", self.config["model"], "--limit", "200", "--max-cost", str(self.config["budgetUsd"])]
            if "provider" in self.config:
                flags += ["--provider", self.config["provider"]]
            if "windowChars" in self.config:
                flags += ["--window-chars", str(self.config["windowChars"])]
            code, latest, progress, error = self.run_cli("rebuild", *flags)
            if latest.get("stopped") == "model_budget":
                self.write("budget", "累計予算の残額では次の処理を予約できません。")
                return False
            if code:
                retries = 0 if progress else retries
                transient = re.search(
                    r"(?:OpenRouter|OpenAI) (?:transport failed|response was invalid|(?:HTTP|provider error) (?:429|5\d\d))|database is locked",
                    error,
                )
                draft_error = error.startswith("V3 editor response must be one JSON object") or re.match(
                    r"V3: (?:claims?\[|claim |events?\[|article |unknown source message ID)", error
                )
                if (transient and retries < 5) or (draft_error and retries < 2):
                    retries += 1
                    wait = min(300, 15 * 2**retries) if transient else 5
                    self.write(error="一時的な接続エラーのため再試行を待っています。" if transient else "編集案を同じ区間で書き直しています。")
                    deadline = time.monotonic() + wait
                    while time.monotonic() < deadline:
                        time.sleep(min(15, max(0, deadline - time.monotonic())))
                        self.write()
                    continue
                if "AI output was truncated" in error:
                    summary = "編集モデルの出力が上限に収まりませんでした。"
                elif draft_error:
                    summary = "編集案が出典または形式の検証を通過しませんでした。"
                elif (provider_status := re.fullmatch(r"OpenAI HTTP (\d{3})", error)):
                    summary = f"OpenAI APIがHTTP {provider_status[1]}を返しました。"
                else:
                    summary = "編集処理が停止しました。"
                self.write("failed", summary + "保存済みの区間から再開できます。")
                print(f"rebuild step failed (exit {code}, retryable={bool(transient)})", flush=True)
                return False
            if progress < 200:
                return True
            retries = 0

    def run(self):
        self.recover_progress()
        if not self.build():
            return
        self.write("validating")
        code, report, _, _ = self.run_cli("validate")
        if code or not report.get("caughtUp"):
            self.write("failed", "出典の検証、または対象範囲の読み取りが完了していません。")
            return
        self.write("indexing")
        while True:
            code, report, _, _ = self.run_cli("index")
            if not code and report.get("remaining") == 0:
                self.write("complete")
                return
            if code or not report.get("embedded"):
                self.write("failed", "検索索引の作成が停止しました。")
                return


if __name__ == "__main__":
    Rebuild(Path(sys.argv[1]).resolve()).run()
