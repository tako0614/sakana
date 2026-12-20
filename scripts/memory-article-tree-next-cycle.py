"""Prepare the next ArticleTree cycle using the existing database and cursors."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import tempfile


def readonly(path):
    connection = sqlite3.connect(Path(path).resolve(strict=True).as_uri() + "?mode=ro", uri=True, timeout=10)
    connection.execute("PRAGMA query_only=ON")
    return connection


def timestamp(text):
    date = datetime.fromisoformat(text)
    if date.tzinfo is None:
        raise ValueError("cutoff must include a timezone")
    return int(date.timestamp() * 1000)


def read_control(candidate):
    try:
        control = json.loads(Path(str(candidate) + ".control.json").read_text())
    except FileNotFoundError:
        return False, set(), set()
    paused = control["pauseRequested"]
    if not isinstance(paused, bool):
        raise ValueError("invalid pause state")
    sets = []
    for name in ("include", "exclude"):
        ids = control[name]
        if not isinstance(ids, list) or not all(isinstance(item, str) and item.isascii()
                                                and item.isdecimal() and 1 <= len(item) <= 20 for item in ids):
            raise ValueError("invalid channel overrides")
        sets.append(set(ids))
    return paused, *sets


def prepare(config, cutoff):
    with closing(readonly(config["policy"])) as policy:
        base_channels = {row[0] for row in policy.execute(
            "SELECT channel_id FROM public_channels WHERE guild_id=?", (config["guild"],))}
    _, include, exclude = read_control(config["candidate"])
    count = 0
    with closing(readonly(config["archive"])) as archive, closing(readonly(config["candidate"])) as candidate:
        archive.execute("BEGIN")
        channels = {channel: (parent, bool(private)) for channel, parent, private in archive.execute(
            "SELECT channel_id,parent_id,is_private FROM channels WHERE guild_id=?", (config["guild"],))}
        included = {channel for channel in include if channel in channels and not channels[channel][1]}
        extended = included | {channel for channel, (parent, private) in channels.items()
                               if parent in included and not private}
        removed = exclude | {channel for channel, (parent, _) in channels.items() if parent in exclude}
        active = sorted((base_channels | extended) - removed)
        if not active:
            raise ValueError("the next cycle has no channels")
        for channel in active:
            cursor = candidate.execute("""SELECT to_ms,to_id FROM article_progress WHERE channel_id=?
                ORDER BY to_ms DESC,to_id DESC LIMIT 1""", (channel,)).fetchone() or (-1, "")
            count += archive.execute("""SELECT count(*) FROM messages
                WHERE guild_id=? AND channel_id=? AND deleted=0 AND is_bot=0
                AND (created_at,message_id)>(?,?) AND created_at<=?""",
                                     (config["guild"], channel, *cursor, cutoff)).fetchone()[0]
        committed = candidate.execute("SELECT coalesce(sum(messages),0) FROM article_progress").fetchone()[0]
    return active, committed, count


def activate(run, config, cutoff_text, cutoff, active, expected):
    policy = run.parent / f"visibility-cycle-{cutoff}.sqlite"
    if policy.exists():
        with closing(readonly(policy)) as existing:
            values = [row[0] for row in existing.execute(
                "SELECT channel_id FROM public_channels WHERE guild_id=? ORDER BY channel_id", (config["guild"],))]
        if values != active:
            raise ValueError("a different channel snapshot already exists for this cutoff")
    else:
        fd = os.open(policy, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        try:
            with closing(sqlite3.connect(policy)) as out, out:
                out.execute("CREATE TABLE public_channels (guild_id TEXT, channel_id TEXT, PRIMARY KEY(guild_id,channel_id))")
                out.executemany("INSERT INTO public_channels VALUES (?,?)", ((config["guild"], channel) for channel in active))
        except BaseException:
            policy.unlink(missing_ok=True)
            raise
    backup = run.parent / f"run.before-cycle-{cutoff}.json"
    if backup.exists():
        if json.loads(backup.read_text()) != config:
            raise ValueError("the preceding cycle backup differs")
    else:
        with open(backup, "x", opener=lambda path, flags: os.open(path, flags, 0o600)) as file:
            file.write(json.dumps(config) + "\n")
    update = {**config, "policy": str(policy), "cutoff": cutoff_text, "expectedMessages": expected, "nextCycle": True}
    with tempfile.NamedTemporaryFile("w", dir=run.parent, delete=False) as file:
        pending = Path(file.name)
        json.dump(update, file)
        file.write("\n")
        file.flush()
        os.fsync(file.fileno())
    try:
        os.replace(pending, run)
    finally:
        pending.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path, help="operator-owned run.json")
    horizon = parser.add_mutually_exclusive_group(required=True)
    horizon.add_argument("--until", help="new ISO 8601 cutoff")
    horizon.add_argument("--latest", action="store_true", help="refresh the rolling cycle to the current time before starting the writer")
    parser.add_argument("--activate", action="store_true", help="replace run.json after a completed cycle")
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    cutoff_text = now.isoformat(timespec="milliseconds") if args.latest else args.until
    cutoff = timestamp(cutoff_text)
    if cutoff > int(now.timestamp() * 1000):
        parser.error("cutoff cannot be in the future")
    run = args.run.resolve(strict=True)
    with (run.parent / "writer.lock").open("rb") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        config = json.loads(run.read_text())
        old_cutoff = timestamp(config["cutoff"])
        status_path = run.parent / "status.json"
        apply = args.activate or args.latest
        status = json.loads(status_path.read_text()) if apply and status_path.exists() else {}
        same_cycle = status.get("guildId") == config["guild"] and status.get("cutoff") == config["cutoff"]
        finished = same_cycle and status.get("phase") == "complete"
        # A rolling cycle can be replanned from the committed cursors after a failure.
        retrying = (args.latest and same_cycle and config.get("nextCycle") is True
                    and not config.get("paused") and status.get("phase") == "failed")
        can_advance = finished or retrying
        if args.latest and (not can_advance or cutoff <= old_cutoff or read_control(config["candidate"])[0]):
            print(json.dumps({"activated": False}))
            return
        if cutoff <= old_cutoff:
            parser.error("cutoff must be newer than the current cycle")
        active, committed, pending = prepare(config, cutoff)
        if apply:
            if not can_advance or status.get("messages") != committed:
                parser.error("the current cycle must be complete before advancing the cutoff")
            activate(run, config, cutoff_text, cutoff, active, committed + pending)
        print(json.dumps({"activeChannels": len(active), "savedMessages": committed,
                          "nextMessages": pending, "expectedMessages": committed + pending, "activated": apply}))


if __name__ == "__main__":
    main()
