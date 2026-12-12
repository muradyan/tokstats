"""Case studies: up to five merged PRs on your tokstats.dev page, with a story.

`tokstats case add <PR-URL>` does this:

1. It computes the effort from the archive: the work in the session that made
   the PR, from the previous PR of that session (or the session start) to this PR.
2. It writes a draft of the story with your own Claude Code (`claude -p`, no
   tools, no saved session). The input is your prompts and Claude's text answers
   in that part of the session, and the PR title and description from `gh`.
   This goes only to Claude, as in the session itself. `--no-ai` skips it.
3. You edit the draft in your editor and confirm. Only then does the text go to
   tokstats.dev. For a PR in a private repository, the page never shows the
   title, the repository or the link.
"""

from __future__ import annotations

import gzip
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from typing import Any, Dict, List, Optional, Tuple

from . import archive, github, parse, paths, server, store

PARTS = (("problem", "The problem"), ("hard_part", "The difficult part"), ("result", "The result"))
TEXT_MIN = 20
TEXT_MAX = 700
EXCERPT_MAX = 60_000

PROMPT = """You write a short case study of one merged pull request for the author's public developer profile. \
Hiring managers read it to see how difficult the work was and how the author solved it.

Use only the material below. Write in the first person, in plain English, with no marketing words.
Return only a JSON object with three keys:
- "problem": what was wrong or needed, and why it mattered;
- "hard_part": the most difficult technical part, and how it was solved;
- "result": what changed. Use numbers only if the material gives them.
Each value: 2 to 4 sentences, at most 600 characters.

Confidentiality rules, which are more important than detail:
- Do not name the company, the product, customers, people, repositories, internal systems or file paths.
  Describe them in general words, for example "an e-commerce backend" or "a payment service".
- Do not include code, secrets, keys, URLs or numbers that are not in the material.

MATERIAL
"""


# ---------------------------------------------------------------- effort


def _session_window(ds: store.Dataset, url: str) -> Tuple[str, Optional[float], float]:
    """(session id, start, end) of the work for a PR: from the previous PR of the
    same session (or the session start) to the time when the session linked this PR."""
    pr = ds.prs.get(url)
    if not pr or not pr.get("sid"):
        raise RuntimeError("tokstats does not know the session that made %s" % url)
    sid, end = pr["sid"], pr.get("ts")
    if end is None:
        end = float("inf")
    start = None
    for other, p in ds.prs.items():
        if other != url and p.get("sid") == sid and p.get("ts") is not None and p["ts"] < end:
            start = p["ts"] if start is None else max(start, p["ts"])
    return sid, start, end


def _inside(ep: Optional[float], start: Optional[float], end: float) -> bool:
    return ep is not None and (start is None or ep > start) and ep <= end


def effort(ds: store.Dataset, url: str) -> Dict[str, int]:
    sid, start, end = _session_window(ds, url)
    slots = set()
    prompts = 0
    tool_calls = 0
    tests = 0
    for ep, _model, s, *_rest in ds.messages.values():
        if s == sid and _inside(ep, start, end):
            slots.add(int(ep // 300))
    for ep, s, _host in ds.prompts.values():
        if s == sid and _inside(ep, start, end):
            prompts += 1
            slots.add(int(ep // 300))
    for ep, s, _name, kinds, *_rest in ds.tools.values():
        if s == sid and _inside(ep, start, end):
            tool_calls += 1
            tests += (kinds or []).count("test")
            slots.add(int(ep // 300))
    return {"minutes": 5 * len(slots), "prompts": prompts, "tool_calls": tool_calls, "tests": tests, "sessions": 1}


# ---------------------------------------------------------------- the draft


def _session_files(sid: str):
    """The archived transcript of the session itself (not its subagents)."""
    for host in paths.list_hosts():
        for rel, path in archive.archived_files(host):
            if rel.endswith("/" + sid + ".jsonl") and "/subagents/" not in "/" + rel:
                yield path


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(str(c.get("text", "")) for c in content if isinstance(c, dict) and c.get("type") == "text")
    return ""


def excerpt(ds: store.Dataset, url: str) -> str:
    """Your prompts and Claude's text answers in the work for this PR.
    No tool calls, no tool output and no file contents."""
    sid, start, end = _session_window(ds, url)
    parts: List[Tuple[float, str]] = []
    for path in _session_files(sid):
        with gzip.open(path, "rt", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict) or rec.get("isSidechain"):
                    continue
                ep = parse._epoch(rec.get("timestamp"))
                if not _inside(ep, start, end):
                    continue
                kind = rec.get("type")
                if kind == "user" and parse._is_prompt(rec):
                    text = _text_of((rec.get("message") or {}).get("content")).strip()
                    if text:
                        parts.append((ep, "ME: " + text[:3000]))
                elif kind == "assistant":
                    text = _text_of((rec.get("message") or {}).get("content")).strip()
                    if text:
                        parts.append((ep, "CLAUDE: " + text[:2000]))
    parts.sort(key=lambda x: x[0])
    out = "\n\n".join(t for _, t in parts)
    if len(out) > EXCERPT_MAX:  # keep the start (the task) and the end (the result)
        out = out[: EXCERPT_MAX // 4] + "\n\n[...]\n\n" + out[-(EXCERPT_MAX * 3 // 4):]
    return out


def pr_info(url: str) -> Dict[str, Any]:
    code, out, err = github._gh(["pr", "view", url, "--json", "title,body,additions,deletions,changedFiles"])
    if code != 0:
        return {}
    try:
        return json.loads(out)
    except ValueError:
        return {}


def _parse_json(text: str) -> Dict[str, str]:
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        raise RuntimeError("Claude did not return a JSON object")
    data = json.loads(m.group(0))
    return {k: str(data.get(k, "")).strip() for k, _ in PARTS}


def ai_draft(ds: store.Dataset, url: str, info: Dict[str, Any]) -> Dict[str, str]:
    material = [
        "PR title: %s" % (info.get("title") or "(unknown)"),
        "PR size: %s lines added, %s removed, %s files" % (info.get("additions"), info.get("deletions"), info.get("changedFiles")),
        "PR description:\n%s" % ((info.get("body") or "(none)")[:4000]),
        "The conversation with Claude Code that made the PR:\n%s" % (excerpt(ds, url) or "(not in the archive)"),
    ]
    cmd = ["claude", "-p", "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--output-format", "text"]
    try:
        proc = subprocess.run(cmd, input=PROMPT + "\n\n".join(material), capture_output=True, text=True,
                              timeout=600, cwd=tempfile.gettempdir())
    except FileNotFoundError:
        raise RuntimeError("Claude Code (`claude`) is not installed; use --no-ai and write the text yourself")
    except subprocess.TimeoutExpired:
        raise RuntimeError("Claude did not answer in 10 minutes; try again, or use --no-ai")
    if proc.returncode != 0:
        raise RuntimeError("claude -p failed: %s" % (proc.stderr.strip() or proc.stdout.strip())[:300])
    return _parse_json(proc.stdout)


# ---------------------------------------------------------------- edit and check


def to_file_text(url: str, title: str, story: Dict[str, str]) -> str:
    lines = [
        "# tokstats case study: %s" % url,
        "# PR title (the page shows it only for a public repository): %s" % (title or "?"),
        "# Edit the three parts below. Lines that start with # are not used.",
        "# Each part: %d to %d characters. Your page shows this text to everyone." % (TEXT_MIN, TEXT_MAX),
        "# Check that it names no company, customer, internal system or secret.",
        "",
    ]
    for key, _ in PARTS:
        lines += ["[%s]" % key, story.get(key, ""), ""]
    return "\n".join(lines)


def from_file_text(text: str) -> Dict[str, str]:
    story: Dict[str, List[str]] = {}
    current = None
    for line in text.splitlines():
        if line.startswith("#"):
            continue
        m = re.match(r"^\[(\w+)\]\s*$", line)
        if m and m.group(1) in dict(PARTS):
            current = m.group(1)
            story[current] = []
        elif current:
            story[current].append(line)
    return {k: "\n".join(story.get(k, [])).strip() for k, _ in PARTS}


def check_story(story: Dict[str, str]) -> None:
    for key, name in PARTS:
        n = len(story.get(key, ""))
        if n < TEXT_MIN or n > TEXT_MAX:
            raise RuntimeError("%s has %d characters; it must have %d to %d" % (name, n, TEXT_MIN, TEXT_MAX))


def edit(text: str) -> str:
    editor = os.environ.get("VISUAL") or os.environ.get("EDITOR") or "vi"
    fd, path = tempfile.mkstemp(prefix="tokstats-case-", suffix=".txt")
    try:
        with os.fdopen(fd, "w") as fh:
            fh.write(text)
        if subprocess.call(shlex.split(editor) + [path]) != 0:
            raise RuntimeError("the editor stopped with an error; nothing was sent")
        with open(path) as fh:
            return fh.read()
    finally:
        os.remove(path)


# ---------------------------------------------------------------- commands


def merged_prs() -> Dict[str, Dict[str, Any]]:
    """The merged PRs with you as the author, as the server checked them."""
    return {p["url"]: p for p in server.server_prs() if p.get("merged")}


def candidates(limit: int = 15) -> List[Dict[str, Any]]:
    """Merged PRs that are good case studies: many code layers first, then size."""
    code = {"database", "api", "ui", "mobile", "infrastructure", "auth", "backend"}
    out = []
    for url, p in merged_prs().items():
        f = p.get("facts")
        if not f:
            continue
        layers = f.get("layers") or []
        out.append({
            "url": url,
            "lines": (f.get("additions") or 0) + (f.get("deletions") or 0),
            "files": f.get("files") or 0,
            "layers": layers,
            "score": (len(set(layers) & code), (f.get("additions") or 0) + (f.get("deletions") or 0)),
        })
    out.sort(key=lambda c: c["score"], reverse=True)
    return out[:limit]


def current() -> List[Dict[str, Any]]:
    return server._api("GET", "/api/cases").get("cases") or []


def _put(cases: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    body = [{k: c.get(k) for k in ("url", "problem", "hard_part", "result", "effort")} for c in cases]
    return server._api("PUT", "/api/cases", {"cases": body}).get("cases") or []


def add(url: str, use_ai: bool = True, story: Optional[Dict[str, str]] = None, yes: bool = False,
        out=sys.stdout) -> List[Dict[str, Any]]:
    if not server.linked():
        raise RuntimeError("this host is not linked; run `tokstats link` first")
    if url not in merged_prs():
        raise RuntimeError("%s is not a merged PR with you as the author on %s "
                           "(see `tokstats case candidates`)" % (url, server.server_url()))
    cases = current()
    if len(cases) >= 5 and url not in [c["url"] for c in cases]:
        raise RuntimeError("you have 5 case studies; remove one first (`tokstats case remove URL`)")
    ds = store.load()
    eff = effort(ds, url) if url in ds.prs else None
    info = pr_info(url)
    if story is None:
        old = next((c for c in cases if c["url"] == url), None)
        if old:
            story = {k: old[k] for k, _ in PARTS}
        elif use_ai:
            print("Claude writes a draft from the session that made this PR. This can take a minute...", file=out)
            story = ai_draft(ds, url, info)
        else:
            story = {k: "" for k, _ in PARTS}
        if not yes:
            story = from_file_text(edit(to_file_text(url, info.get("title") or "", story)))
    check_story(story)
    print("", file=out)
    for key, name in PARTS:
        print("%s:\n  %s\n" % (name, story[key].replace("\n", "\n  ")), file=out)
    if eff:
        print("Effort (self-reported): %(minutes)d active minutes, %(prompts)d prompts, "
              "%(tool_calls)d tool calls, %(tests)d test runs" % eff, file=out)
    if not yes:
        answer = input("Show this case study on your page on %s? [y/N] " % server.server_url())
        if answer.strip().lower() not in ("y", "yes"):
            raise RuntimeError("nothing was sent")
    new = dict(story, url=url, effort=eff)
    rest = [c for c in cases if c["url"] != url]
    pos = next((i for i, c in enumerate(cases) if c["url"] == url), len(rest))
    return _put(rest[:pos] + [new] + rest[pos:])


def remove(url: str) -> List[Dict[str, Any]]:
    cases = current()
    if url not in [c["url"] for c in cases]:
        raise RuntimeError("%s is not one of your case studies" % url)
    return _put([c for c in cases if c["url"] != url])
