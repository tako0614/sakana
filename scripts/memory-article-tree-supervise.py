"""Supervise the isolated main article-tree rebuild with aggregate-only status."""

import json
import os
import re
import selectors
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path


HEARTBEAT_SECONDS = 15
TRANSIENT = re.compile(
    r"OpenAI (?:transport failed|response was invalid|HTTP (?:429|5\d\d))|database is locked",
    re.IGNORECASE,
)


def readonly(path):
    connection = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
    connection.execute("PRAGMA query_only=ON")
    return connection


def table_exists(connection, name):
    return connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def transient_db_lock(error):
    code = getattr(error, "sqlite_errorcode", None)
    if isinstance(code, int):
        return (code & 0xFF) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
    message = str(error).lower()
    return "database is locked" in message or "database table is locked" in message or "database schema is locked" in message


def required_path(value, key):
    if not isinstance(value, str) or not value or not Path(value).is_absolute():
        raise ValueError(f"{key} must be an absolute path")
    return value


def amount(value, key, allow_zero=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not (0 <= value < 1_000_000):
        raise ValueError(f"{key} must be a bounded USD amount")
    if not allow_zero and value == 0:
        raise ValueError(f"{key} must be positive")
    return float(value)


class Supervisor:
    def __init__(self, config_path):
        self.root = config_path.parent
        config = json.loads(config_path.read_text(encoding="utf-8"))
        if not isinstance(config, dict):
            raise ValueError("run.json must be an object")
        self.config = config
        for key in ("release", "archive", "policy", "candidate"):
            required_path(config.get(key), key)
        if config.get("paused") is not None:
            required_path(config["paused"], "paused")
        if not isinstance(config.get("guild"), str) or not re.fullmatch(r"[0-9]+", config["guild"]):
            raise ValueError("guild must be a numeric ID")
        if not isinstance(config.get("cutoff"), str) or not config["cutoff"]:
            raise ValueError("cutoff must be a nonempty string")
        if isinstance(config.get("expectedMessages"), bool) or not isinstance(config.get("expectedMessages"), int) or config["expectedMessages"] < 0:
            raise ValueError("expectedMessages must be a nonnegative integer")
        self.draft_workers = config.get("draftWorkers", 1)
        if type(self.draft_workers) is not int or not 1 <= self.draft_workers <= 2 ** 53 - 1:
            raise ValueError("draftWorkers must be a positive safe integer")
        self.initial_draft_slots = config.get("initialDraftSlots", self.draft_workers)
        if type(self.initial_draft_slots) is not int or not 1 <= self.initial_draft_slots <= self.draft_workers:
            raise ValueError("initialDraftSlots must be between 1 and draftWorkers")
        self.service_tier = config.get("serviceTier", "default")
        if self.service_tier not in ("default", "flex"):
            raise ValueError("serviceTier must be default or flex")
        self.bottom_up = config.get("bottomUp", False)
        if not isinstance(self.bottom_up, bool):
            raise ValueError("bottomUp must be a boolean")
        self.prefer_ipv4 = config.get("preferIPv4", False)
        if not isinstance(self.prefer_ipv4, bool):
            raise ValueError("preferIPv4 must be a boolean")
        self.budget = amount(config.get("budgetUsd"), "budgetUsd")
        self.cap = amount(config.get("remainingCapUsd"), "remainingCapUsd")
        self.prior = amount(config.get("priorCommittedUsd"), "priorCommittedUsd", allow_zero=True)
        self.prior_spent = amount(config.get("priorSpentUsd", self.prior), "priorSpentUsd", allow_zero=True)
        if self.prior + self.cap > self.budget + 0.000001:
            raise ValueError("priorCommittedUsd plus remainingCapUsd exceeds budgetUsd")
        self.candidate = Path(config["candidate"])
        self.control = Path(str(self.candidate) + ".control.json")
        self.ledger = Path(str(self.candidate) + ".ledger.sqlite")
        self.child = None
        self.stopping = False
        with closing(readonly(config["policy"])) as policy:
            self.channels = {row[0] for row in policy.execute(
                "SELECT channel_id FROM public_channels WHERE guild_id=?", (config["guild"],)
            )}
        self.status = {
            "guildId": config["guild"], "phase": "rebuilding", "windows": 0,
            "messages": 0, "episodes": 0, "claims": 0, "articles": 0,
            "expectedMessages": config["expectedMessages"], "spentUsd": round(self.prior_spent, 6),
            "budgetUsd": self.budget,
            "activeChannels": len(self.channels), "cutoff": config["cutoff"],
            "draftWorkers": self.draft_workers, "draftBatchSize": 0, "serviceTier": self.service_tier,
        }

    def stop(self, _signum, _frame):
        self.stopping = True
        if self.child and self.child.poll() is None:
            self.child.terminate()

    def read_progress(self):
        # Commit one coherent snapshot only after both databases have been read.
        # A lock in the ledger must not leave newer page counts beside older spend.
        progress = {}
        if self.candidate.exists():
            with closing(readonly(self.candidate)) as db:
                if table_exists(db, "article_progress"):
                    windows, messages = db.execute(
                        "SELECT COUNT(*),COALESCE(SUM(messages),0) FROM article_progress"
                    ).fetchone()
                    progress["windows"] = windows
                    progress["messages"] = messages
                if progress.get("windows", 0) == 0 and table_exists(db, "article_windows"):
                    progress["windows"] = db.execute("SELECT COUNT(*) FROM article_windows").fetchone()[0]
                if table_exists(db, "article_pages"):
                    progress["articles"] = db.execute("SELECT COUNT(*) FROM article_pages").fetchone()[0]
        if self.ledger.exists():
            with closing(readonly(self.ledger)) as db:
                totals = db.execute(
                    "SELECT reported_usd + estimated_usd,reserved_usd,unknown_calls FROM ai_model_budgets WHERE id=?",
                    ("article-tree-trial:" + self.config["guild"],),
                ).fetchone() if table_exists(db, "ai_model_budgets") else None
                if totals is not None:
                    spent, reserved, unknown_calls = totals
                    progress["spentUsd"] = round(self.prior_spent + spent, 6)
                    progress["reservedUsd"] = round(self.prior - self.prior_spent + reserved, 6)
                    progress["uncertainCalls"] = unknown_calls
                    progress["admissionAvailableUsd"] = round(max(0, self.cap - (spent + reserved)), 6)
                elif table_exists(db, "ai_model_calls"):
                    current = db.execute(
                        "SELECT COALESCE(SUM(COALESCE(reported_usd,0)+COALESCE(estimated_usd,0)),0) "
                        "FROM ai_model_calls WHERE guild_id=? AND role IN (?,?,?)",
                        (self.config["guild"], "memory-article-editor", "memory-article-link-review",
                         "memory-article-organization"),
                    ).fetchone()[0]
                    progress["spentUsd"] = round(self.prior_spent + float(current), 6)
        self.status.update(progress)

    def write(self, phase=None, error=None, refresh=True):
        if refresh:
            try:
                self.read_progress()
            except sqlite3.Error as failure:
                if not transient_db_lock(failure):
                    raise
                # Keep the last complete aggregate snapshot; still refresh the heartbeat.
        if phase:
            self.status["phase"] = phase
            self.status.pop("error", None)
        if phase == "budget" and error is None:
            reserved = self.status.get("reservedUsd", 0)
            error = f"費用概算 ${self.status['spentUsd']:.2f}。料金未確定の予約 ${reserved:.2f} を含めると、次の処理を予約できません。"
        if error:
            self.status["error"] = error
        try:
            desired = json.loads(self.control.read_text(encoding="utf-8"))
            self.status["pendingInclude"] = len(set(desired["include"]) - self.channels)
            self.status["pendingExclude"] = len(set(desired["exclude"]) & self.channels)
        except (FileNotFoundError, ValueError, KeyError, TypeError):
            self.status["pendingInclude"] = self.status["pendingExclude"] = 0
        self.status["updatedAt"] = int(time.time() * 1000)
        fd, temporary = tempfile.mkstemp(prefix=".status-", suffix=".json", dir=self.root)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as output:
                json.dump(self.status, output, ensure_ascii=False, separators=(",", ":"))
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, self.root / "status.json")
        finally:
            Path(temporary).unlink(missing_ok=True)

    def command(self):
        release = Path(self.config["release"])
        throttle_limit = self.status.get("lastOpenAIThrottle", {}).get("limit")
        initial_slots = min(self.draft_workers, throttle_limit) if type(throttle_limit) is int and throttle_limit > 0 else self.initial_draft_slots
        return [
            "/usr/bin/node",
            *(["--dns-result-order=ipv4first", "--no-network-family-autoselection"] if self.prefer_ipv4 else []),
            "--import", str(release / "node_modules/tsx/dist/loader.mjs"),
            str(release / "scripts/memory-article-tree.ts"), "--main",
            "--guild", self.config["guild"], "--archive", self.config["archive"],
            *(["--paused-v3", self.config["paused"]] if self.config.get("paused") else []),
            "--visibility-from", self.config["policy"],
            "--db", str(self.candidate), "--until", self.config["cutoff"],
            "--max-cost", str(self.cap), "--reasoning-effort", self.config.get("reasoningEffort", "low"),
            "--draft-workers", str(self.draft_workers),
            "--initial-draft-slots", str(initial_slots),
            "--service-tier", self.service_tier,
            *(["--bottom-up"] if self.bottom_up else []),
            *(["--next-cycle"] if self.config.get("nextCycle") else []),
            *(["--organize"] if self.config.get("organize") else []),
            *(["--repair-existing"] if self.config.get("repairExisting") else []),
        ]

    def run_once(self):
        transient_seen = False
        budget_stop = False
        output_truncated = False
        command = self.command()
        with subprocess.Popen(command, cwd="/root/sakana", stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, bufsize=0) as child:
            self.child = child
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                pending = b""
                while True:
                    events = selector.select(HEARTBEAT_SECONDS)
                    if not events:
                        self.write()
                        if self.stopping:
                            break
                        continue
                    chunk = os.read(child.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    lines = (pending + chunk).split(b"\n")
                    pending = lines.pop()[-8192:]
                    for raw in lines:
                        line = raw.decode("utf-8", errors="replace")[:8192]
                        try:
                            value = json.loads(line)
                        except ValueError:
                            if TRANSIENT.search(line):
                                transient_seen = True
                            if line == "AI output was truncated":
                                output_truncated = True
                                print("Article editor output was truncated after the expanded retries.", file=sys.stderr, flush=True)
                            continue
                        if isinstance(value, dict) and value.get("stopped") in ("budget", "model_budget"):
                            budget_stop = True
                            remaining = value.get("remainingUsd")
                            if type(remaining) in (int, float) and 0 <= remaining <= self.cap:
                                self.status["budgetStopAvailableUsd"] = round(remaining, 6)
                        if isinstance(value, dict) and value.get("phase") in ("paused", "rebuilding"):
                            self.status["phase"] = value["phase"]
                        if isinstance(value, dict) and type(value.get("draftBatchSize")) is int:
                            self.status["draftBatchSize"] = value["draftBatchSize"]
                        if isinstance(value, dict) and isinstance(value.get("batch"), dict):
                            self.status["lastDraftBatch"] = value["batch"]
                        if isinstance(value, dict) and isinstance(value.get("openAIThrottle"), dict):
                            self.status["lastOpenAIThrottle"] = value["openAIThrottle"]
                        if isinstance(value, dict) and isinstance(value.get("existingArticleRepair"), dict):
                            self.status["existingArticleRepair"] = value["existingArticleRepair"]
                        if isinstance(value, dict) and isinstance(value.get("sourceRepair"), dict):
                            self.status["lastSourceRepair"] = value["sourceRepair"]
                        if isinstance(value, dict) and type(value.get("draftRetry")) is int:
                            self.status["lastDraftRetry"] = {
                                "cause": value.get("cause", ""), "transportCode": value.get("transportCode"),
                                "at": int(time.time() * 1000)
                            }
                    self.write()
                    if self.stopping:
                        break
            code = child.wait()
            self.child = None
        self.status["draftBatchSize"] = 0
        return code, budget_stop, transient_seen, output_truncated

    @staticmethod
    def available_budget(status):
        if "admissionAvailableUsd" in status:
            return status["admissionAvailableUsd"]
        return round(max(0, status["budgetUsd"] - status["spentUsd"] - status.get("reservedUsd", 0)), 6)

    def previous_budget_stop(self):
        try:
            status = json.loads((self.root / "status.json").read_text(encoding="utf-8"))
            if (status["phase"] == "budget" and status["cutoff"] == self.config["cutoff"]
                    and status["budgetUsd"] == self.budget):
                return status.get("budgetStopAvailableUsd", self.available_budget(status))
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return None

    def wait_for_budget(self, available):
        self.status["budgetStopAvailableUsd"] = available
        while not self.stopping:
            self.write("budget")
            if self.available_budget(self.status) > available:
                break
            time.sleep(HEARTBEAT_SECONDS)
        self.status.pop("budgetStopAvailableUsd", None)

    def run(self):
        signal.signal(signal.SIGTERM, self.stop)
        signal.signal(signal.SIGINT, self.stop)
        budget_stop = self.previous_budget_stop()
        if budget_stop is not None:
            self.wait_for_budget(budget_stop)
        attempts = 0
        while not self.stopping:
            self.write("rebuilding")
            before = self.status["windows"]
            code, budget_stop, transient, output_truncated = self.run_once()
            if self.stopping:
                return 0
            if budget_stop or code == 2:
                self.write("budget")
                self.wait_for_budget(self.status.get("budgetStopAvailableUsd", self.available_budget(self.status)))
                continue
            if code == 0:
                # Never claim completion from a stale heartbeat. A concurrent link
                # transaction may hold the read lock after the child exits.
                while not self.stopping:
                    try:
                        self.read_progress()
                        break
                    except sqlite3.Error as failure:
                        if not transient_db_lock(failure):
                            raise
                        self.write(refresh=False)
                        time.sleep(5)
                if self.stopping:
                    return 0
                if self.status["messages"] != self.config["expectedMessages"]:
                    if not self.config.get("nextCycle"):
                        self.write("failed", "対象メッセージの処理件数が予定件数と一致しません。")
                        return 0
                    # A daily plan counts a live archive. Deleted messages can change
                    # the total before the writer exhausts the cycle's eligible windows.
                    self.status["expectedMessages"] = self.status["messages"]
                self.write("complete")
                return 0
            transient = transient or code == 75
            if not transient:
                message = ("編集モデルの出力が再試行でも途中で切れました。" if output_truncated else
                           "記事の再構築が停止しました。保存済みの区間から再開できます。")
                self.write("failed", message)
                return 0
            attempts = 1 if self.status["windows"] > before else min(attempts + 1, 4)
            message = ("編集モデルの出力が途中で切れたため、保存済みの続きから再試行します。" if output_truncated else
                       "一時的な接続エラーのため再試行を待っています。")
            self.write(error=message)
            deadline = time.monotonic() + min(120, 10 * 2**attempts)
            while time.monotonic() < deadline and not self.stopping:
                time.sleep(min(HEARTBEAT_SECONDS, max(0, deadline - time.monotonic())))
                self.write()
        return 0


def main():
    if len(sys.argv) != 2:
        print("article-tree supervisor requires one run.json path", file=sys.stderr)
        return 2
    supervisor = None
    try:
        supervisor = Supervisor(Path(sys.argv[1]).resolve())
        return supervisor.run()
    except (OSError, ValueError, KeyError, sqlite3.Error, subprocess.SubprocessError):
        if supervisor is not None:
            try:
                supervisor.write("failed", "起動または進捗の確認に失敗しました。設定と候補DBを確認してください。")
            except (OSError, sqlite3.Error):
                pass
        print("article-tree supervisor stopped before completing; inspect aggregate status and configuration", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
