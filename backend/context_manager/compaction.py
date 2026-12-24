"""Compact known workspace result formats while retaining source locations."""
import json
import re


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _ranges(numbers, start, end):
    missing = []
    cursor = start
    for number in sorted(numbers):
        if cursor < number:
            missing.append([cursor, number - 1])
        cursor = number + 1
    if cursor <= end:
        missing.append([cursor, end])
    return missing


def compact_known_result(text, tool_name, focus, target_tokens, count_text):
    """Return an explicitly marked excerpt or a lossless encoding, if it fits.

    Unknown formats and evidence that cannot fit are left to the caller.
    Every candidate is measured with the serving tokenizer.
    """
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        return None

    candidates = []
    if tool_name == "list_files" and isinstance(data, list) and all(
        isinstance(item, dict) and set(item) == {"path", "type"}
        and isinstance(item["path"], str) and isinstance(item["type"], str)
        for item in data
    ):
        groups = {}
        for item in data:
            groups.setdefault(item["type"], []).append(item["path"])
        candidates.append({"format": "paths_by_type", "paths": groups})
    if tool_name == "search_code" and isinstance(data, dict) and isinstance(data.get("matches"), list):
        matches = data["matches"]
        if all(isinstance(m, dict) and set(m) == {"path", "line", "text"}
               and isinstance(m["path"], str) and isinstance(m["line"], int)
               and isinstance(m["text"], str) for m in matches):
            groups = {}
            for match in matches:
                groups.setdefault(match["path"], []).append([match["line"], match["text"]])
            candidates.append({**data, "format": "path_to_line_and_text", "matches": groups})
    # JSON whitespace alone can also be removed without losing any information.
    candidates.append(data)
    for candidate in candidates:
        encoded = _json(candidate)
        if encoded != text and count_text(encoded) <= target_tokens:
            return encoded

    if tool_name != "read_file" or not isinstance(data, dict) or not isinstance(data.get("content"), str):
        return None
    # Unknown metadata is retained. Never split a source line.
    lines = data["content"].splitlines(keepends=True)
    start = data.get("start_line", 1)
    if not isinstance(start, int) or isinstance(start, bool) or start < 1 or len(lines) < 2:
        return None
    terms = {word.lower() for word in re.findall(r"[A-Za-z_][A-Za-z_0-9]{2,}", focus)
             if word.lower() not in {"the", "and", "this", "that", "with", "from", "what", "file", "code"}}
    structural = re.compile(r"^\s*(?:async\s+def|def|class|function|export|import|from|interface|type|except|raise|throw)\b")
    errors = re.compile(r"\b(?:error|exception|failed|failure|traceback|fatal)\b", re.I)
    scored = []
    for index, line in enumerate(lines):
        lower = line.lower()
        hits = sum(1 for term in terms if term in lower)
        score = (8 if errors.search(line) else 0) + min(hits, 6) * 3 + (3 if structural.search(line) else 0)
        if index == 0 or index == len(lines) - 1:
            score += 1
        if score:
            scored.append((-score, index))
    scored.sort()
    if not scored:
        return None

    # Start with high value lines and their neighbours. Shrink the selection
    # using exact token counts rather than assuming characters equal tokens.
    order = []
    seen = set()
    for _, index in scored:
        for neighbour in (index, index - 1, index + 1, index - 2, index + 2):
            if 0 <= neighbour < len(lines) and neighbour not in seen:
                seen.add(neighbour)
                order.append(neighbour)
    take = min(len(order), max(1, target_tokens * 3 // max(1, sum(len(lines[i]) for i in order) // len(order))))
    while take >= 1:
        selected = sorted(order[:take])
        if len(selected) == len(lines):
            return None
        excerpts = []
        for index in selected:
            number = start + index
            if excerpts and excerpts[-1]["end_line"] == number - 1:
                excerpts[-1]["end_line"] = number
                excerpts[-1]["text"] += lines[index]
            else:
                excerpts.append({"start_line": number, "end_line": number, "text": lines[index]})
        result = {key: value for key, value in data.items() if key != "content"}
        result.update({
            "excerpts": excerpts,
            "omitted_line_ranges": _ranges([start + i for i in selected], start, start + len(lines) - 1),
            "note": "Selected source lines only. Original remains in history. Read omitted ranges for exact context.",
        })
        encoded = _json(result)
        if count_text(encoded) <= target_tokens:
            return encoded
        take //= 2
    return None
