"""Point into a verified description without assigning game meaning to its sentences."""

from __future__ import annotations

import re
from time import perf_counter

from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_engine.execution_control import (
    ExecutionCancelled,
    check_execution_cancelled,
)

from .source_evidence import _key, verified_selection

_SECTIONS = {"passive": "extra_info", "skill": "skills", "talent": "talents"}
_TAGS = {"passive": "P", "skill": "S", "talent": "T"}
_PAIRS = dict(zip("（(【[「『“《", "）)】]」』”》", strict=True))
_TOKEN = re.compile(
    r"\{[^{}\r\n]*\}|</?[A-Za-z]+(?:=[^<>\r\n]*)?>|\\n|\r\n?|.", re.DOTALL
)
_FORMAT = re.compile(
    r"\{(?:LINK#[NPST]\d{1,12}|/LINK)\}|</?(?:i|b)>|<color=#[\da-fA-F]{6,8}>|</color>"
)
_TERM = re.compile(r"\{LINK#N(\d{1,12})\}")
_REF = re.compile(r"\{LINK#([PST])(\d{1,12})\}")
_ADDITION = re.compile(r"还会|此外|额外|改为|另外|同时|进一步|至多")
_LABEL = re.compile(r"\{param\d+(?::[\w.]+)?\}")
_NEWLINE = re.compile(r"\\n|\r\n?|\n")


def _spans(text):
    # String offsets (not UTF-8 byte offsets) are private. A literal \n is
    # two characters in the source. Only split outside protected ranges.
    start, stack, spans = 0, [], []
    for match in _TOKEN.finditer(text):
        token = match[0]
        if token in _PAIRS:
            stack.append(_PAIRS[token])
        elif token.startswith("{LINK#"):
            stack.append("{/LINK}")
        elif stack and stack[-1] == token:
            stack.pop()
        elif token in _PAIRS.values() or token == "{/LINK}":
            return [(0, len(text))], False
        elif not stack and token in ("。", "！", "？", "\n", "\\n", "\r", "\r\n"):
            end = match.end() if token in ("。", "！", "？") else match.start()
            if text[start:end].strip():
                spans.append((start, end))
            start = match.end()
    if stack:
        return [(0, len(text))], False
    if text[start:].strip():
        spans.append((start, len(text)))
    return spans, True


def _visible(raw):
    text = _FORMAT.sub("", raw).strip()
    if not text or not text.isprintable() or re.search(r"[{}<>]", _LABEL.sub("", text)):
        return
    # Keep a whole clause, or just its locator. Never clip a condition.
    if len(json_bytes(text)) <= 680:
        return text


def components(meta, actor, source, row, *, references=None):
    raw = row["desc_template"]
    record = row["desc_source"]["record_id"]
    identity = [
        1,
        meta["version_line"],
        meta["upstream_commit"],
        actor,
        meta["character_id"],
        meta["depot"],
        source,
        fingerprint(raw),
    ]
    spans, balanced = _spans(raw)
    parent, previous = None, None
    previous_end = 0
    for ordinal, (start, end) in enumerate(spans, 1):
        if ordinal % 64 == 0:
            check_execution_cancelled()
        # A blank line starts a new paragraph. In particular the final
        # branch of a list must not become the context of the next paragraph.
        breaks = _NEWLINE.findall(raw, previous_end, start)
        previous_end = end
        if len(breaks) > 1:
            parent, previous = None, None
        fragment = raw[start:end]
        text = _visible(fragment) if balanced else None
        item = {}
        if text:
            item["text"] = text
            # Additional sentences within one bullet do not end its list.
            bullet = text.startswith(("·", "•"))
            context = parent if bullet else previous
            if context and len(json_bytes(context)) <= 440:
                item["context"] = context
            if not bullet:
                if text.endswith(("：", ":")):
                    parent = text
                elif breaks:
                    parent = None
        else:
            parent = None
        previous = text
        # Select on the raw links after preserving the neighbouring text.
        # Keep the ordinal and key identical to the unfiltered parts read.
        if references and not references.intersection(_refs(fragment)):
            continue
        yield {
            "component": "v1_" + fingerprint([identity, start, end]),
            "locator": {
                "section": _SECTIONS[source["kind"]],
                "record": record,
                "ordinal": ordinal,
                "total": len(spans),
            },
            **item,
        }


def _refs(text):
    return {(tag, int(value)) for tag, value in _REF.findall(text)}


def _record(source):
    return _TAGS[source["kind"]], source.get("record", source.get("skill_id"))


def related(selected, source, row):
    """A shared nomenclature entry is weaker than an explicit P/S/T reference."""
    text = row["desc_template"]
    terms, refs = set(_TERM.findall(text)), _refs(text)
    options = []
    for item in selected[2]:
        other = item.get("source")
        if not other or source == other:
            continue
        other_row = selected[1][_key(other)]
        other_text = other_row["desc_template"]
        if _record(other) in refs or _record(source) in _refs(other_text):
            reason = "reference"
        elif terms.intersection(_TERM.findall(other_text)):
            reason = "term_only"
        elif any(
            isinstance(name, str) and len(name) >= 2 and name in description
            for name, description in (
                (row.get("name"), other_text),
                (other_row.get("name"), text),
            )
        ):
            reason = "title_only"
        else:
            continue
        options.append({"source": other, "basis": reason, "check": item["check"]})
    options.sort(
        key=lambda x: (
            ("reference", "term_only", "title_only").index(x["basis"]),
            x["check"] == "locked",
            x["source"]["kind"] != "talent",
        )
    )
    return (
        {"related": options[:2], "more_related": max(0, len(options) - 2)}
        if options
        else {}
    )


def _candidates(actor, selected):
    meta, records, entries = selected
    if len(entries) > 48:
        return
    active = {_record(r["source"]) for r in entries if r["check"] == "selected"}
    for entry in entries:
        if entry["check"] != "selected":
            continue
        src = entry["source"]
        row = records[_key(src)]
        raw = row["desc_template"]
        if len(raw) > 2048:
            continue
        direct = src["kind"] == "talent" and (_refs(raw) & (active - {_record(src)}))
        if direct:
            yield 0, meta, actor, src, row, direct
        elif _ADDITION.search(raw):
            yield 1 if src["kind"] == "passive" else 2, meta, actor, src, row, None


def preflight_line(plan, loaded, draft):
    """Stay within the same read. No resolution of parameters, SQL or hit traces."""
    try:
        deadline = perf_counter() + 0.012
        choices = []
        for actor, snapshot in loaded:
            check_execution_cancelled()
            if perf_counter() >= deadline:
                return
            chosen = verified_selection(plan, actor, loaded=snapshot)
            if chosen:
                choices.extend(_candidates(actor, chosen))
        # Rank before segmenting. A short budget may suppress the whole line
        # but should not silently change which source has priority.
        choices.sort(key=lambda x: x[0])
        for priority, meta, actor, src, row, refs in choices:
            check_execution_cancelled()
            if perf_counter() >= deadline:
                return
            for part in components(meta, actor, src, row, references=refs):
                if perf_counter() >= deadline:
                    return
                if not part.get("text"):
                    continue
                if priority and not (
                    part.get("context") and _ADDITION.search(part["text"])
                ):
                    continue
                locator = {
                    **part["locator"],
                    **{
                        k: meta[k]
                        for k in (
                            "character_id",
                            "depot",
                            "version_line",
                            "upstream_commit",
                            "rank",
                        )
                    },
                }
                answer = {
                    **part,
                    "actor": actor,
                    "source": src,
                    "locator": locator,
                    "reason": "source_clause",
                    "revision": draft["revision"],
                    "input_sha256": draft["input_sha256"],
                }
                if len(json_bytes(answer)) > 1024:
                    answer.pop("text", None)
                    answer.pop("context", None)
                if len(json_bytes(answer)) <= 1024:
                    return answer
    except ExecutionCancelled:
        raise
    except Exception:  # noqa: BLE001 - An optional line cannot invalidate the actual preflight.
        return None
