"""Local inference prompt builders for the episode corpus and older Evex corpora.

The episode layout mirrors export-episodes.mjs:view(). Text normalization mirrors
src/mimic/serialize.js:normalize(); callers pass raw text exactly once.
"""

import hashlib
import re


def has_piece(sp, piece):
    return sp.piece_to_id(piece) != sp.unk_id()


def verify_tokenizer(blob, path):
    """Check SFT RUN_ID and the explicit hash on offline-RL candidate artifacts."""
    expected = (blob.get("resume") or {}).get("run_id", {}).get("data", {}).get("tokenizer")
    hashes = [value for value in (expected, blob.get("tokenizer_sha256")) if value]
    if str(blob.get("artifact_stage", "")).startswith("episode_") and not hashes:
        raise ValueError("RL checkpoint is missing tokenizer identity")
    if hashes:
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if any(actual != value for value in hashes):
            raise ValueError(f"checkpoint/tokenizer hash 不一致: {path}")


def corpus_format(sp):
    # v14 still contains <|a|> for anonymous context speakers. Check body first.
    if has_piece(sp, "<|body|>"):
        return "episode"
    if has_piece(sp, "<|s0|>"):
        return "legacy_named"
    if has_piece(sp, "<|a|>"):
        return "legacy_relative"
    if has_piece(sp, "<|other|>"):
        return "legacy_other"
    raise ValueError("未対応の tokenizer: 話者トークンが見つからない")


def speaker_count(sp):
    count = 0
    while has_piece(sp, f"<|s{count}|>"):
        count += 1
    return count


def speaker_token(sp, rank):
    if isinstance(rank, int):
        count = speaker_count(sp)
        if not 0 <= rank < count:
            raise ValueError(f"話者順位 {rank} は範囲外 (0..{count - 1})")
        return f"<|s{rank}|>"
    if isinstance(rank, str) and rank in "abcdefghz" and has_piece(sp, f"<|{rank}|>"):
        return f"<|{rank}|>"
    if rank == "other" and has_piece(sp, "<|other|>"):
        return "<|other|>"
    raise ValueError(f"この tokenizer に話者 {rank!r} は無い")


def channel_token(sp, channel):
    piece = "<|cx|>" if channel == "x" else f"<|c{channel}|>"
    if not has_piece(sp, piece):
        raise ValueError(f"この tokenizer に channel {channel!r} は無い")
    return piece


def normalize(text):
    """Match serialize.js, including control-token escaping before URL replacement."""
    out = str(text or "")
    out = re.sub(r"```[a-zA-Z0-9+#-]*\n?([\s\S]*?)```",
                 lambda m: f"<code>{m.group(1)}</code>", out)
    out = re.sub(r"<\|([^|>]{0,40})\|>", r"<\1>", out)
    out = out.replace("<|", "<")
    out = re.sub(r"https?://\S+", "<url>", out)
    out = re.sub(r"<a?:([a-zA-Z0-9_]{2,32}):\d{15,25}>", r":\1:", out)
    out = re.sub(r"<@[!&]?\d{15,25}>", "<mention>", out)
    out = re.sub(r"<#\d{15,25}>", "<channel>", out)
    out = re.sub(r"<t:\d+(?::[tTdDfFR])?>", "<time>", out)
    out = re.sub(r"@everyone|@here", "<mention>", out)
    return re.sub(r"\r\n|[\n\r\v\f\u0085\u2028\u2029]", "<nl>", out).strip()


def message_text(text):
    return normalize(text) or "<file>"


def build_prompt(sp, turns, target, *, channel="0", reply_to=None, fmt=None):
    """Build a response prefix. turns have id/speaker/text/reply_to (original ids)."""
    fmt = fmt or corpus_format(sp)
    refs = {turn["id"]: i for i, turn in enumerate(turns)}
    if fmt == "episode":
        parts = [channel_token(sp, channel), "<|conv|>"]
        for i, turn in enumerate(turns):
            parts.extend((f"m{i} ", speaker_token(sp, turn['speaker'])))
            if turn.get("reply_to") is not None:
                parent = refs.get(turn["reply_to"])
                parts.append(f"<|re|>m{parent}" if parent is not None else "<|re|>unknown")
            parts.extend(("<|body|>", message_text(turn["text"])))
        parts.append(speaker_token(sp, target))
        if reply_to is not None:
            parent = refs.get(reply_to)
            parts.append(f"<|re|>m{parent}" if parent is not None else "<|re|>unknown")
        parts.append("<|body|>")
        return "".join(parts)

    parts = [channel_token(sp, channel)] if fmt == "legacy_named" and has_piece(sp, "<|cx|>") else []
    parts.append("<|conv|>")
    for turn in turns:
        parts.append(speaker_token(sp, turn["speaker"]))
        if fmt == "legacy_named" and turn.get("reply_to") is not None:
            parts.append("<|re|>")
            parent = next((t for t in turns if t["id"] == turn["reply_to"]), None)
            if parent is not None:
                parts.append(speaker_token(sp, parent["speaker"]))
        parts.append(message_text(turn["text"]))
    parts.append(speaker_token(sp, target))
    if fmt == "legacy_named" and reply_to is not None:
        parent = next((t for t in turns if t["id"] == reply_to), None)
        if parent is not None:
            parts.extend(("<|re|>", speaker_token(sp, parent["speaker"])))
    return "".join(parts)


def fit_prompt(sp, turns, target, *, channel="0", reply_to=None, fmt=None,
               max_turns=16, context=1024, reserve=80):
    """Remove oldest complete turns; never cut a header, body, or target parent."""
    selected = list(turns[-max_turns:]) if max_turns else []
    while True:
        prompt = build_prompt(sp, selected, target, channel=channel,
                              reply_to=reply_to, fmt=fmt)
        ids = sp.encode(prompt, out_type=int)
        if len(ids) + reserve <= context:
            return prompt, ids, selected
        if not selected or (reply_to is not None and selected[0]["id"] == reply_to):
            raise ValueError("最後の発言と返信ヘッダが context に収まらない。短い入力か --max-new を使う")
        selected.pop(0)


def response_text(sp, output_ids, prompt_length, end_id):
    """Decode only new tokens and stop on the first response end/role boundary."""
    suffix = output_ids[prompt_length:]
    if end_id in suffix:
        suffix = suffix[:suffix.index(end_id)]
    raw = sp.decode(suffix)
    boundary = re.search(r"<\|(?:s\d+|[a-hz]|other|c\d+|cx|conv|re|body|end)\|>", raw)
    if boundary:
        raw = raw[:boundary.start()]
    return raw.replace("<nl>", "\n").replace("<code>", "```\n").replace("</code>", "\n```").strip()
