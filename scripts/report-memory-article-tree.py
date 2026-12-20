#!/usr/bin/env python3
"""Read-only aggregate comparison for a scoped article-tree memory trial.

The paused V3 database's v3_jobs rows define the reviewed windows. Output is
aggregate-only: no guild/channel/user/message IDs or private text are emitted.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any


def open_readonly(path: str) -> sqlite3.Connection:
    resolved = Path(path).resolve()
    if not resolved.is_file():
        raise ValueError(f"database does not exist: {path}")
    db = sqlite3.connect(f"file:{resolved.as_posix()}?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only = ON")
    return db


def columns(db: sqlite3.Connection, table: str) -> set[str]:
    return {str(row[1]) for row in db.execute(f'PRAGMA table_info("{table}")')}


def require(db: sqlite3.Connection, table: str, names: set[str]) -> None:
    actual = columns(db, table)
    if not actual:
        raise ValueError(f"required table missing: {table}")
    missing = sorted(names - actual)
    if missing:
        raise ValueError(f"{table} missing columns: {', '.join(missing)}")


def snowflake(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def get_scope(db: sqlite3.Connection, guild: str) -> list[dict[str, Any]]:
    require(db, "v3_jobs", {"guild_id", "job_id", "channel_id", "from_id", "to_id", "from_ms", "to_ms"})
    rows = db.execute("""
        SELECT job_id, channel_id, from_id, to_id, from_ms, to_ms
        FROM v3_jobs WHERE guild_id = ?
        ORDER BY channel_id, from_ms, from_id
    """, (guild,)).fetchall()
    if not rows:
        raise ValueError("paused-v3 database has no v3_jobs windows for --guild")
    scope = []
    for row in rows:
        lo, hi = snowflake(row["from_id"]), snowflake(row["to_id"])
        if lo is None or hi is None:
            raise ValueError("v3_jobs source bounds must be numeric message IDs")
        scope.append({"job_id": str(row["job_id"]), "channel": row["channel_id"], "from_id": lo, "to_id": hi,
                      "from_ms": int(row["from_ms"]), "to_ms": int(row["to_ms"])})
    return scope


def in_scope(channel: Any, message_id: Any, created_at: Any, scope: list[dict[str, Any]]) -> bool:
    ident = snowflake(message_id)
    if ident is None or created_at is None:
        return False
    at = int(created_at)
    return any(w["channel"] == channel and w["from_id"] <= ident <= w["to_id"]
               and w["from_ms"] <= at <= w["to_ms"] for w in scope)


def source_scope_set(rows: list[sqlite3.Row], scope: list[dict[str, Any]]) -> set[str]:
    return {str(r["message_id"]) for r in rows
            if in_scope(r["channel_id"], r["message_id"], r["created_at"], scope)}


def v2_report(db: sqlite3.Connection, guild: str, scope: list[dict[str, Any]]) -> tuple[dict[str, Any], list[set[str]]]:
    for table, fields in {
        "v2_episodes": {"id", "guild_id", "channel_id", "at_ms", "end_ms", "verdict"},
        "v2_episode_messages": {"episode_id", "message_id", "role"},
    }.items():
        require(db, table, fields)
    section_cols = columns(db, "v2_sections")
    join_section = "JOIN v2_sections s ON s.id=e.section_id AND s.guild_id=e.guild_id" if "section_id" in columns(db, "v2_episodes") and section_cols else ""
    rows = db.execute(f"""
        SELECT e.id, e.channel_id, e.at_ms, e.end_ms, e.verdict
        FROM v2_episodes e {join_section} WHERE e.guild_id = ?
    """, (guild,)).fetchall()
    result = {"ok": 0, "weak": 0}
    scoped_core_messages: list[set[str]] = []
    channel_times: dict[Any, list[tuple[int, int]]] = defaultdict(list)
    for window in scope:
        channel_times[window["channel"]].append((window["from_ms"], window["to_ms"]))
    contiguous: dict[Any, list[tuple[int, int]]] = {}
    for channel, intervals in channel_times.items():
        merged: list[list[int]] = []
        for start, end in sorted(intervals):
            if merged and start <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], end)
            else:
                merged.append([start, end])
        contiguous[channel] = [(x[0], x[1]) for x in merged]
    for ep in rows:
        if ep["verdict"] not in result or not any(
            start <= int(ep["at_ms"]) and int(ep["end_ms"]) <= end
            for start, end in contiguous.get(ep["channel_id"], [])
        ):
            continue
        sources = db.execute("SELECT message_id FROM v2_episode_messages WHERE episode_id=? AND role='core'", (ep["id"],)).fetchall()
        ids = [snowflake(x["message_id"]) for x in sources]
        if not ids or any(value is None for value in ids):
            continue
        if not all(any(w["channel"] == ep["channel_id"] and w["from_id"] <= value <= w["to_id"]
                       for w in scope) for value in ids):
            continue
        result[ep["verdict"]] += 1
        scoped_core_messages.append({str(x["message_id"]) for x in sources})
    result["total"] = result["ok"] + result["weak"]
    return result, scoped_core_messages


def v3_report(db: sqlite3.Connection, guild: str, scope: list[dict[str, Any]]) -> tuple[dict[str, Any], set[str], set[str]]:
    require(db, "v3_event_sources", {"guild_id", "episode_id", "message_id", "channel_id", "created_at"})
    all_rows = db.execute("""
        SELECT episode_id, message_id, channel_id, created_at FROM v3_event_sources WHERE guild_id=?
    """, (guild,)).fetchall()
    grouped: dict[int, list[sqlite3.Row]] = defaultdict(list)
    for row in all_rows:
        grouped[int(row["episode_id"])].append(row)
    scoped_events = {episode_id: rows for episode_id, rows in grouped.items()
                     if rows and all(in_scope(r["channel_id"], r["message_id"], r["created_at"], scope) for r in rows)}
    events = set(scoped_events)
    event_sources = {str(r["message_id"]) for rows in scoped_events.values() for r in rows}
    union_sources = set(event_sources)
    article_sources: set[str] = set()
    article_paths: set[str] = set()
    for table in ("v3_claim_sources", "v3_article_evidence"):
        if not columns(db, table):
            continue
        cols = columns(db, table)
        if {"guild_id", "message_id", "channel_id", "created_at"} <= cols:
            if table == "v3_article_evidence" and {"path", "revision"} <= cols and columns(db, "v3_article_sources"):
                rows = db.execute("""
                    SELECT e.path,e.message_id,e.channel_id,e.created_at FROM v3_article_evidence e
                    WHERE e.guild_id=? AND e.revision=(SELECT MAX(x.revision) FROM v3_article_sources x
                      WHERE x.guild_id=e.guild_id AND x.path=e.path)
                """, (guild,)).fetchall()
            else:
                rows = db.execute(f"SELECT message_id,channel_id,created_at FROM {table} WHERE guild_id=?", (guild,)).fetchall()
            selected = source_scope_set(rows, scope)
            union_sources |= selected
            if table == "v3_article_evidence":
                article_sources = selected
                article_paths = {str(r["path"]) for r in rows
                                 if "path" in r.keys() and in_scope(r["channel_id"], r["message_id"], r["created_at"], scope)}
    article_counts: dict[str, int] = {"pages": 0, "paragraphs": 0, "paragraph_chars": 0, "links": 0}
    if columns(db, "v3_article_sources"):
        current = db.execute("""
            SELECT path,MAX(revision) AS revision FROM v3_article_sources WHERE guild_id=? GROUP BY path
        """, (guild,)).fetchall()
        current_map = {str(r["path"]): int(r["revision"]) for r in current if str(r["path"]) in article_paths}
        article_counts["pages"] = len(current_map)
        if columns(db, "v3_article_paragraphs") and current_map:
            paragraphs = db.execute("""
                SELECT path,revision,text FROM v3_article_paragraphs WHERE guild_id=?
            """, (guild,)).fetchall()
            selected_paragraphs = [r for r in paragraphs if current_map.get(str(r["path"])) == int(r["revision"])]
            article_counts["paragraphs"] = len(selected_paragraphs)
            article_counts["paragraph_chars"] = sum(len(str(r["text"])) for r in selected_paragraphs)
        if columns(db, "links") >= {"guild_id", "src", "dst"} and current_map:
            article_counts["links"] = sum(1 for r in db.execute("SELECT src,dst FROM links WHERE guild_id=?", (guild,))
                                           if str(r["src"]) in current_map and str(r["dst"]) in current_map)
    return {"original_events": len(events), "event_source_messages": len(event_sources),
            "article_source_messages": len(article_sources), "union_source_messages": len(union_sources),
            "articles": article_counts}, article_sources, union_sources


def article_report(db: sqlite3.Connection, scope: list[dict[str, Any]], expected_windows: int) -> tuple[dict[str, Any], set[str]]:
    require(db, "article_pages", {"path", "title", "summary", "aliases"})
    require(db, "article_paragraphs", {"id", "path", "text"})
    require(db, "article_sources", {"paragraph_id", "message_id", "channel_id", "created_at"})
    require(db, "article_links", {"from_path", "to_path"})
    require(db, "article_windows", {"id", "conversations", "covered", "skipped"})
    pages = {str(r[0]) for r in db.execute("SELECT path FROM article_pages")}
    paragraphs = db.execute("SELECT id,path,text FROM article_paragraphs").fetchall()
    paragraph_chars = sum(len(str(r["text"])) for r in paragraphs)
    links = db.execute("SELECT from_path,to_path FROM article_links").fetchall()
    edges = {(str(r["from_path"]), str(r["to_path"])) for r in links}
    broken = sum(1 for a, b in edges if a not in pages or b not in pages)
    valid = {(a, b) for a, b in edges if a in pages and b in pages}
    reciprocal = sum(1 for a, b in valid if a < b and (b, a) in valid)

    # Weakly connected components describe page chains without leaking paths.
    adjacency: dict[str, set[str]] = defaultdict(set)
    for a, b in valid:
        adjacency[a].add(b)
        adjacency[b].add(a)
    seen: set[str] = set()
    components = 0
    for path in pages:
        if path in seen or not adjacency.get(path):
            continue
        components += 1
        stack = [path]
        seen.add(path)
        while stack:
            for neighbor in adjacency[stack.pop()]:
                if neighbor not in seen:
                    seen.add(neighbor)
                    stack.append(neighbor)

    source_rows = db.execute("""
        SELECT message_id,channel_id,created_at FROM article_sources
    """).fetchall()
    cited = source_scope_set(source_rows, scope)
    window_rows = db.execute("SELECT conversations,covered,skipped FROM article_windows").fetchall()
    counts = {name: sum(int(r[name] or 0) for r in window_rows) for name in ("conversations", "covered", "skipped")}
    cited_windows = sum(1 for r in window_rows if int(r["covered"] or 0) > 0)
    skipped_windows = sum(1 for r in window_rows if int(r["skipped"] or 0) > 0)
    return {
        "pages": len(pages), "paragraphs": len(paragraphs), "paragraph_chars": paragraph_chars,
        "links": len(edges), "reciprocal_link_pairs": reciprocal,
        "weakly_connected_page_chains": components, "pages_in_link_chains": len(seen),
        "broken_links": broken, "linked_pages": len({p for edge in valid for p in edge}),
        "cited_source_messages_in_scope": len(cited), "examined_conversations": counts["conversations"],
        "cited_conversations": counts["covered"], "skipped_conversations": counts["skipped"],
        "windows_examined": len(window_rows), "windows_with_citations": cited_windows,
        "windows_with_skips": skipped_windows, "windows_observed": len(window_rows),
        "window_coverage_denominator": expected_windows,
        "window_coverage_complete": len(window_rows) == expected_windows,
    }, cited


def subset_range_report(scope: list[dict[str, Any]]) -> list[dict[str, int]]:
    by_channel: dict[Any, list[dict[str, Any]]] = defaultdict(list)
    for window in scope:
        by_channel[window["channel"]].append(window)
    report = []
    for index, rows in enumerate(sorted(by_channel.values(), key=lambda group: min(w["from_ms"] for w in group)), start=1):
        intervals: list[list[int]] = []
        for row in sorted(rows, key=lambda item: item["from_ms"]):
            if intervals and row["from_ms"] <= intervals[-1][1]:
                intervals[-1][1] = max(intervals[-1][1], row["to_ms"])
            else:
                intervals.append([row["from_ms"], row["to_ms"]])
        for start, end in intervals:
            report.append({"channel_group": index, "windows": sum(
                1 for row in rows if start <= row["from_ms"] and row["to_ms"] <= end),
                "from_ms": start, "to_ms": end})
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-v2", required=True, help="V2 SQLite database (opened read-only)")
    parser.add_argument("--paused-v3", required=True, help="Frozen paused V3 SQLite database with v3_jobs scope")
    parser.add_argument("--trial", required=True, help="Article-tree SQLite database (opened read-only)")
    parser.add_argument("--guild", required=True, help="Guild ID present in both baseline databases")
    args = parser.parse_args()
    opened: list[sqlite3.Connection] = []
    try:
        v2 = open_readonly(args.baseline_v2); opened.append(v2)
        v3 = open_readonly(args.paused_v3); opened.append(v3)
        trial = open_readonly(args.trial); opened.append(trial)
        scope = get_scope(v3, args.guild)
        require(trial, "article_windows", {"id", "conversations", "covered", "skipped"})
        trial_window_rows = trial.execute("SELECT id FROM article_windows").fetchall()
        known_jobs = {w["job_id"]: w for w in scope}
        trial_ids = [str(row["id"]) for row in trial_window_rows]
        extras = set(trial_ids) - set(known_jobs)
        if extras:
            raise ValueError("article_windows contains IDs outside paused V3 job scope")
        if len(set(trial_ids)) != len(trial_ids):
            raise ValueError("article_windows contains duplicate window IDs")
        demonstrated_scope = [known_jobs[window_id] for window_id in trial_ids]
        v2_data, v2_episodes = v2_report(v2, args.guild, scope)
        v3_data, prior_article_sources, prior_union_sources = v3_report(v3, args.guild, scope)
        articles, article_cited = article_report(trial, demonstrated_scope, len(scope))
        matched_per_episode = [core & article_cited for core in v2_episodes]
        core_ids = set().union(*v2_episodes) if v2_episodes else set()
        overlap = core_ids & article_cited
        v2_provenance = {
            "eligible_episodes": len(v2_episodes),
            "core_message_ids": sum(len(core) for core in v2_episodes),
            "episodes_with_at_least_one_article_excerpt": sum(bool(matched) for matched in matched_per_episode),
            "episodes_with_all_core_messages_in_article_excerpts": sum(
                bool(core) and matched == core for core, matched in zip(v2_episodes, matched_per_episode)),
            "matched_core_message_ids": len(overlap),
            "distinct_scoped_core_message_ids": len(core_ids),
            "prior_v3_article_source_message_ids": len(prior_article_sources),
            "core_messages_in_prior_v3_articles": len(core_ids & prior_article_sources),
            "core_messages_in_prior_v3_all_sources": len(core_ids & prior_union_sources),
            "interpretation": "Exact message-link overlap proxy; not semantic coverage.",
        }
        result = {
            "scope": {"reviewed_windows": len(scope), "demonstrated_windows": len(demonstrated_scope),
                      "channels": len({w["channel"] for w in scope}),
                      "demonstrated_channel_ranges": subset_range_report(demonstrated_scope)},
            "v2_events_fully_inside_reviewed_spans": v2_data,
            "paused_v3": v3_data,
            "article_trial": articles,
            "v2_core_provenance": v2_provenance,
            "partial_run": {"reviewed_window_denominator": len(scope),
                            "demonstrated_windows": len(demonstrated_scope),
                            "unobserved_windows": max(0, len(scope) - len(demonstrated_scope)),
                            "denominator_is_full_reviewed_scope": True},
        }
        print(json.dumps(result, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
        return 0
    except (sqlite3.Error, ValueError, KeyError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    finally:
        for db in opened:
            db.close()


if __name__ == "__main__":
    raise SystemExit(main())
