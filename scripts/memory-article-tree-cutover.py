"""Promote a fresh ArticleTree when it covers the previous reader's channel ranges."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time


def load(path):
    return json.loads(path.read_text())


def readonly(path):
    return closing(sqlite3.connect(Path(path).resolve(strict=True).as_uri() + "?mode=ro", uri=True))


def channel_bounds(config):
    with readonly(config["candidate"]) as db:
        ranges = {}
        for channel, start, first, end, last in db.execute(
                "SELECT channel_id,from_ms,from_id,to_ms,to_id FROM article_progress ORDER BY channel_id,from_ms,from_id"):
            previous = ranges.get(channel)
            ranges[channel] = (previous[0] if previous else (start, first), max((end, last), previous[1]) if previous else (end, last))
        return ranges


def missing_channels(previous, candidate):
    return [channel for channel, (first, last) in previous.items() if channel not in candidate
            or candidate[channel][0] > first or candidate[channel][1] < last]


def install(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        pending = Path(file.name)
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    try:
        pending.chmod(path.stat().st_mode & 0o777 if path.exists() else 0o600)
        os.replace(pending, path)
    finally:
        pending.unlink(missing_ok=True)


def system_field(name):
    return subprocess.check_output(["systemctl", "show", "sakana.service", "-p", name, "--value"], text=True).strip()


def verify_live(release, reader, builder, wait=60):
    invocation = system_field("InvocationID")
    entrypoint = os.fsencode(release / "host/boot.ts")
    for _ in range(wait):
        if system_field("InvocationID") != invocation:
            raise RuntimeError("bot restarted before it was ready")
        pid = system_field("MainPID")
        proc = Path("/proc") / pid
        try:
            command = (proc / "cmdline").read_bytes().split(b"\0") if pid.isdigit() and int(pid) else []
            env = (proc / "environ").read_bytes().split(b"\0") if entrypoint in command else []
        except (FileNotFoundError, ProcessLookupError):
            env = []
        if not env:
            time.sleep(1)
            continue
        for name, value in (("MEMORY_ARTICLE_TREE_DB_PATH", reader), ("MEMORY_ARTICLE_TREE_BUILD_DB_PATH", builder),
                            ("MEMORY_V3_BUILD_STATUS_PATH", builder.parent / "status.json")):
            if os.fsencode(f"{name}={value}") not in env:
                raise RuntimeError("unexpected running configuration for " + name)
        journal = subprocess.run(["journalctl", "--no-pager", "-o", "cat", "-g", "^Logged in as ",
                                  "_SYSTEMD_INVOCATION_ID=" + invocation], capture_output=True, text=True)
        if journal.returncode not in (0, 1):
            raise RuntimeError("could not verify the Discord login")
        if "Logged in as " in journal.stdout:
            return
        time.sleep(1)
    raise RuntimeError("Discord readiness timed out")


def restart():
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "restart", "sakana.service"], check=True)


def change_bot(dropin, before, after, release, reader, builder):
    if dropin.read_bytes() != before:
        raise RuntimeError("bot configuration changed during preflight")
    install(dropin, after)
    try:
        restart()
        verify_live(release, reader, builder)
    except BaseException:
        if dropin.read_bytes() == after:
            install(dropin, before)
            restart()
        raise


def binding(key, path):
    return os.fsencode(f"Environment={key}={path}\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("old_run", type=Path)
    parser.add_argument("new_run", type=Path)
    parser.add_argument("release", type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--dropin", type=Path, default=Path("/etc/systemd/system/sakana.service.d/90-release.conf"))
    args = parser.parse_args()
    old, new = map(load, (args.old_run, args.new_run))
    if any(old[k] != new[k] for k in ("guild", "archive", "policy", "cutoff")) or new.get("paused") or new.get("nextCycle"):
        raise ValueError("runs must use the same original history and frozen scope, with a fresh candidate")
    reader, builder = map(Path, (old["candidate"], new["candidate"]))
    if reader.samefile(builder):
        raise ValueError("build and serving databases must be separate")
    status = load(args.new_run.parent / "status.json")
    control = load(Path(str(builder) + ".control.json"))
    previous = channel_bounds(old)
    if not previous:
        raise ValueError("previous build has no committed ranges")
    remaining = missing_channels(previous, channel_bounds(new))
    print(json.dumps({"channelsToCatchUp": len(remaining), "previousChannels": len(previous), "phase": status["phase"]}), flush=True)
    if remaining or status["phase"] not in ("complete", "rebuilding") or control.get("pauseRequested"):
        return
    before = args.dropin.read_bytes()
    read_old = binding("MEMORY_ARTICLE_TREE_DB_PATH", reader)
    read_new = binding("MEMORY_ARTICLE_TREE_DB_PATH", builder)
    if binding("MEMORY_ARTICLE_TREE_BUILD_DB_PATH", builder) not in before:
        raise RuntimeError("the bot is assigned to another build")
    receipt = args.new_run.parent / "reader-promoted.json"
    if read_new in before:
        try:
            verify_live(args.release, builder, builder)
        except RuntimeError:
            # Resume an interruption after replacing the drop-in but before restarting.
            verify_live(args.release, reader, builder)
            if not args.apply or args.dropin.read_bytes() != before:
                raise
            try:
                restart()
                verify_live(args.release, builder, builder)
            except BaseException:
                if args.dropin.read_bytes() == before:
                    install(args.dropin, before.replace(read_new, read_old))
                    restart()
                raise
    else:
        if before.count(read_old) != 1:
            raise RuntimeError("previous serving database changed")
        verify_live(args.release, reader, builder)
        subprocess.run(["/usr/bin/node", "--import", str(args.release / "node_modules/tsx/dist/loader.mjs"),
                        str(Path(__file__).with_name("check-article-promotion.mjs")), str(args.new_run), str(args.release)], check=True)
        if not args.apply:
            return
        if load(Path(str(builder) + ".control.json")).get("pauseRequested") or missing_channels(channel_bounds(old), channel_bounds(new)):
            return
        change_bot(args.dropin, before, before.replace(read_old, read_new), args.release, builder, builder)
    if args.apply:
        install(receipt, (json.dumps({"reader": str(builder), "previous": str(reader), "at": int(time.time())}) + "\n").encode())


if __name__ == "__main__":
    main()
