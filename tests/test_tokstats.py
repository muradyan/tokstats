import json
import time

import pytest

from tokstats import archive, hook, paths, report, store
from tokstats.cli import main
from tokstats.parse import classify_command, parse_lines


def _assistant(mid, req, ts, sid, usage, content=None, model="claude-opus-5-5"):
    return {
        "type": "assistant",
        "sessionId": sid,
        "timestamp": ts,
        "requestId": req,
        "cwd": "/Users/dev/projects/shop",
        "uuid": "u-" + mid + "-" + str(len(json.dumps(content or []))),
        "message": {"id": mid, "model": model, "usage": usage, "content": content or []},
    }


def _user(uuid, ts, sid, content, **extra):
    rec = {"type": "user", "sessionId": sid, "timestamp": ts, "uuid": uuid,
           "cwd": "/Users/dev/projects/shop", "message": {"role": "user", "content": content}}
    rec.update(extra)
    return rec


def _transcript(sid="s1", day="2026-11-20"):
    usage_first = {"input_tokens": 10, "output_tokens": 1, "cache_read_input_tokens": 1000,
                   "cache_creation_input_tokens": 100}
    usage_final = dict(usage_first, output_tokens=500)
    return [
        _user(sid + "-p1", day + "T10:00:00Z", sid, "add a checkout page"),
        # one API response, streamed as three lines that repeat the usage
        _assistant("msg_01" + sid, "req_1", day + "T10:00:05Z", sid, usage_first,
                   [{"type": "text", "text": "ok"}]),
        _assistant("msg_01" + sid, "req_1", day + "T10:00:06Z", sid, usage_final,
                   [{"type": "tool_use", "id": sid + "-toolu_1", "name": "Edit",
                     "input": {"file_path": "/x/shop/app.py", "old_string": "a\nb\n",
                               "new_string": "a\nB\nc\n"}}]),
        _assistant("msg_01" + sid, "req_1", day + "T10:00:07Z", sid, usage_final,
                   [{"type": "tool_use", "id": sid + "-toolu_2", "name": "Bash",
                     "input": {"command": "pytest -q && git commit -m 'add page'"}}]),
        _user(sid + "-r1", day + "T10:00:09Z", sid, [{"type": "tool_result", "tool_use_id": "toolu_2"}],
              toolUseResult={"stdout": "ok"}),
        _user(sid + "-m1", day + "T10:00:10Z", sid, "<local-command-stdout>x</local-command-stdout>"),
        {"type": "pr-link", "sessionId": sid, "timestamp": day + "T10:05:00Z",
         "prNumber": 7, "prRepository": "dev/shop", "prUrl": "https://github.com/dev/shop/pull/7"},
        {"type": "pr-link", "sessionId": sid, "timestamp": day + "T10:06:00Z",
         "prNumber": 7, "prRepository": "dev/shop", "prUrl": "https://github.com/dev/shop/pull/7"},
        {"type": "cost-state", "sessionId": sid, "totalLinesAdded": 40, "totalLinesRemoved": 3},
        {"type": "session-owner", "sessionId": sid, "accountUuid": "acc-1"},
        "not json at all",
    ]


def _lines(records):
    return [r if isinstance(r, str) else json.dumps(r) for r in records]


def test_parse_keeps_each_response_once_with_final_usage():
    data = parse_lines(_lines(_transcript()))
    assert len(data["messages"]) == 1
    (ep, model, sid, i, o, cr, cw) = next(iter(data["messages"].values()))
    assert (model, sid, i, o, cr, cw) == ("claude-opus-5-5", "s1", 10, 500, 1000, 100)


def test_parse_prompts_tools_prs():
    data = parse_lines(_lines(_transcript()))
    assert list(data["prompts"]) == ["s1-p1"]  # no tool results, no command output
    kinds = {t[2]: t[3] for t in data["tools"].values()}
    assert kinds["Bash"] == ["commit", "test"]
    assert [t[4] for t in data["tools"].values() if t[2] == "Edit"] == [".py"]
    assert list(data["prs"]) == ["https://github.com/dev/shop/pull/7"]
    edit = [t for t in data["tools"].values() if t[2] == "Edit"][0]
    assert edit[5:7] == [2, 1]
    assert data["sessions"]["s1"]["provider"] == "anthropic"
    assert data["owners"]["s1"] == "acc-1"
    assert data["sessions"]["s1"]["cwd"] == "/Users/dev/projects/shop"


@pytest.mark.parametrize(
    "cmd,kinds",
    [
        ("git -C /repo commit -m x", ["commit"]),
        ("gh pr create --fill", ["pr_create"]),
        ("cd app && npm run test", ["test"]),
        ("cargo test --all", ["test"]),
        ("git status", []),
        ("pip install pytest-cov", []),
    ],
)
def test_classify_command(cmd, kinds):
    assert classify_command(cmd) == kinds


@pytest.fixture
def env(tmp_path, monkeypatch):
    claude = tmp_path / "claude"
    (claude / "projects" / "-Users-dev-shop").mkdir(parents=True)
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(claude))
    monkeypatch.setenv("TOKSTATS_HOME", str(tmp_path / "tokstats"))
    paths.save_config({"host": "laptop"})
    return claude


def _write_session(claude, sid, day, rel_dir="-Users-dev-shop"):
    path = claude / "projects" / rel_dir / (sid + ".jsonl")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(_lines(_transcript(sid, day))) + "\n")
    return path


def test_collect_keeps_deleted_transcripts_and_merges_stats(env):
    p1 = _write_session(env, "s1", "2026-11-20")
    _write_session(env, "s2", "2026-11-21")
    (env / "stats-cache.json").write_text(json.dumps({
        "lastComputedDate": "2026-11-21",
        "dailyActivity": [{"date": "2026-06-01", "messageCount": 9, "sessionCount": 2, "toolCallCount": 4}],
        "dailyModelTokens": [
            {"date": "2026-06-01", "tokensByModel": {"claude-opus-5-5": 4000}},
            {"date": "2026-11-20", "tokensByModel": {"claude-opus-5-5": 3220}},  # 2x the exact 1610
            {"date": "2026-11-21", "tokensByModel": {"claude-opus-5-5": 3220}},
        ],
    }))
    (env / "settings.json").write_text(json.dumps({"cleanupPeriodDays": 30}))

    res = archive.collect_local()
    assert (res["copied"], res["archived"]) == (2, 2)
    assert archive.collect_local()["copied"] == 0  # nothing changed

    p1.unlink()  # Claude Code deletes an old transcript
    assert archive.collect_local()["archived"] == 2

    ds = store.load()
    s = report.compute(ds)
    assert s["activity"]["sessions"] == 2 + 2  # two exact + two from the stats history
    assert s["tokens"]["total"] == 2 * 1610
    assert s["tokens"]["stats_cache_overcount"] is None  # under 1M tokens a day: no ratio
    assert s["tokens"]["only_in_stats_cache_estimate"] == 4000
    assert s["outcomes"]["prs_worked_on"] == 1
    assert s["outcomes"]["commits"] == 2
    assert (s["outcomes"]["lines_added"], s["outcomes"]["lines_removed"]) == (4, 2)
    assert s["period"]["from"] == "2026-06-01"
    assert s["hosts"][0]["cleanup_period_days"] == 30
    for render in (report.render_text, report.render_markdown, report.render_json):
        assert "laptop" in render(s)


def test_redact_hides_project_names(env):
    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    s = report.compute(store.load(), redact=True)
    text = report.render_text(s) + report.render_markdown(s) + report.render_json(s)
    assert "shop" not in text.replace("dev/shop", "")
    assert s["projects"][0]["project"] == "project-01"


def test_same_session_on_two_hosts_counts_once(env):
    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    other = paths.host_dir("server") / "projects" / "-Users-dev-shop" / "s1.jsonl.gz"
    other.parent.mkdir(parents=True)
    src = paths.host_dir("laptop") / "projects" / "-Users-dev-shop" / "s1.jsonl.gz"
    other.write_bytes(src.read_bytes())
    s = report.compute(store.load())
    assert s["activity"]["sessions"] == 1
    assert s["tokens"]["total"] == 1610


def test_hook_install_and_uninstall_keep_other_settings(env):
    (env / "settings.json").write_text(json.dumps({"model": "opus", "hooks": {"Stop": [{"hooks": []}]}}))
    assert hook.install().startswith("installed")
    assert hook.install() == "already installed"
    data = json.loads((env / "settings.json").read_text())
    assert data["model"] == "opus" and "Stop" in data["hooks"]
    assert "tokstats collect" in data["hooks"]["SessionEnd"][0]["hooks"][0]["command"]
    assert hook.uninstall() == "removed"
    data = json.loads((env / "settings.json").read_text())
    assert "SessionEnd" not in data["hooks"] and data["model"] == "opus"


def test_hook_updates_an_old_command(env):
    old = {"hooks": {"SessionEnd": [{"hooks": [{"type": "command",
                                                "command": "/old/bin/tokstats collect --quiet"}]}]}}
    (env / "settings.json").write_text(json.dumps(old))
    assert hook.state() == "outdated"
    assert hook.install().startswith("updated")
    data = json.loads((env / "settings.json").read_text())
    entries = data["hooks"]["SessionEnd"]
    assert len(entries) == 1
    assert entries[0]["hooks"][0]["command"].endswith("collect --background")
    assert hook.state() == "installed"


def test_collect_background_starts_a_separate_process(env, monkeypatch):
    calls = []

    class FakePopen:
        def __init__(self, cmd, **kw):
            calls.append((cmd, kw))

    monkeypatch.setattr("tokstats.cli.subprocess.Popen", FakePopen)
    assert main(["collect", "--background"]) == 0
    cmd, kw = calls[0]
    assert cmd[-3:] == ["tokstats", "collect", "--quiet"] and kw["start_new_session"] is True
    assert not paths.host_dir("laptop").joinpath("manifest.json").exists()


def test_host_lock_is_exclusive(env):
    import threading
    order = []
    with paths.host_lock("laptop"):
        t = threading.Thread(target=lambda: (paths.host_lock("laptop").__enter__(), order.append("second")))
        t.start()
        t.join(0.3)
        order.append("first")
    t.join(2)
    assert order == ["first", "second"]


def test_hook_refuses_invalid_settings(env):
    (env / "settings.json").write_text("{not json")
    with pytest.raises(RuntimeError):
        hook.install()
    assert (env / "settings.json").read_text() == "{not json"


def test_cli_end_to_end(env, capsys):
    _write_session(env, "s1", time.strftime("%Y-%m-%d"))
    assert main(["collect"]) == 0
    assert main(["report", "--format", "md"]) == 0
    out = capsys.readouterr().out
    assert "### Outcomes" in out and "laptop" in out
    assert main(["status"]) == 0


def test_project_name():
    assert report.project_name("/Users/dev/shop") == "shop"
    assert report.project_name("/Users/dev/shop/.claude/worktrees/feature-x") == "shop"
    assert report.project_name("/Users/dev") == "~"
    assert report.project_name("/home/dev/api.0123456789abcdef") == "api"
    assert report.project_name(None) == "(unknown)"


def test_line_changes_and_rewrites():
    from tokstats.parse import line_changes, provider_of
    assert line_changes("a\nb\nc\n", "a\nc\nd\n") == [1, 1]
    recs = []
    for i, content in enumerate(["x\ny\n", "x\nz\nw\n"]):
        recs.append(_assistant("m%d" % i, "r%d" % i, "2026-11-20T10:00:0%dZ" % i, "s1",
                               {"input_tokens": 1, "output_tokens": 1},
                               [{"type": "tool_use", "id": "t%d" % i, "name": "Write",
                                 "input": {"file_path": "/a.py", "content": content}}]))
    data = parse_lines(_lines(recs))
    assert [t[5:7] for t in data["tools"].values()] == [[2, 0], [2, 1]]
    assert provider_of("msg_vrtx_01X") == "vertex"
    assert provider_of("msg_bdrk_01X") == "bedrock"
    assert provider_of("msg_011CgX") == "anthropic"
    assert provider_of("3bcd0351-aaaa") is None


def test_card_is_valid_svg(env):
    import xml.etree.ElementTree as ET
    from datetime import date
    from tokstats.card import _short_tokens, render_card

    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    s = report.compute(store.load(), redact=True)
    for theme in ("auto", "light", "dark"):
        svg = render_card(s, theme=theme, today=date(2026, 11, 27))
        root = ET.fromstring(svg)
        assert root.tag.endswith("svg")
        assert "2026-11-20: 5 min" in svg
    assert _short_tokens(19.02e9) == "19B"
    assert _short_tokens(4.56e6) == "4.6M"
    assert _short_tokens(950) == "950"


def test_schedule_time_parse():
    from tokstats.schedule import _parse_time
    assert _parse_time("09:30") == (9, 30)
    with pytest.raises(RuntimeError):
        _parse_time("25:00")


def test_sync_without_remotes(env, capsys):
    _write_session(env, "s1", "2026-11-20")
    assert main(["sync", "--no-verify"]) == 0
    assert "laptop: 1 transcripts found, 1 copied" in capsys.readouterr().out
    assert main(["card", "-o", str(env / "card.svg")]) == 0
    assert (env / "card.svg").read_text().startswith("<svg")


def test_card_push_saves_the_target_and_sync_pushes_again(env, monkeypatch, capsys):
    from tokstats import github

    _write_session(env, "s1", time.strftime("%Y-%m-%d"))
    assert main(["collect"]) == 0
    pushed = []
    monkeypatch.setattr(github, "viewer_login", lambda: "dev")
    monkeypatch.setattr(github, "push_file", lambda repo, path, content, msg: pushed.append((repo, path, content)) or True)
    monkeypatch.setattr(github, "verify", lambda urls, force=False: {"known": 0, "checked_now": 0,
                                                                     "merged_by_viewer": 0, "viewer": "dev"})
    assert main(["card", "--push"]) == 0
    assert pushed[0][0] == "dev/dev" and pushed[0][1] == "tokstats-card.svg"
    assert pushed[0][2].startswith("<svg")
    assert paths.load_config()["card_push"]["repo"] == "dev/dev"
    assert main(["sync"]) == 0
    assert len(pushed) == 2
    assert main(["card", "--push-stop"]) == 0
    assert "card_push" not in paths.load_config()


def test_push_file_refuses_bad_names():
    from tokstats import github

    with pytest.raises(RuntimeError):
        github.push_file("not a repo", "x.svg", "", "m")
    with pytest.raises(RuntimeError):
        github.push_file("a/b", "../x.svg", "", "m")


def test_day_rows_hold_totals_and_no_names(env):
    from tokstats import server

    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    rows = server.day_rows(store.load())
    assert len(rows) == 1
    r = rows[0]
    assert r["host"] == "laptop" and r["date"] == "2026-11-20"
    assert r["tokens"]["claude-opus-5-5"] == [10, 500, 1000, 100]
    assert r["sessions"] == 1 and r["prompts"] == 1 and r["commits"] == 1 and r["tests"] == 1
    assert r["languages"] == {"Python": 1}
    assert r["prs"] == ["https://github.com/dev/shop/pull/7"]
    assert r["slots"] and len(r["slots"]) == 48
    text = json.dumps(rows)
    assert "shop/app.py" not in text and "checkout" not in text and "/Users/dev" not in text


def test_link_upload_and_unlink(env, monkeypatch, capsys):
    from tokstats import github, server

    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    calls = []

    def fake_request(method, url, body=None, token=None, timeout=60):
        calls.append((method, url.split("://", 1)[1].split("/", 1)[1], body, token))
        if url.endswith("/api/link/start"):
            return {"id": "i1", "code": "tokstats-link-abc", "file": "tokstats-link.txt"}
        if url.endswith("/api/link/finish"):
            return {"token": "tsk_x", "login": "dev", "public": False, "url": "https://t/u/dev"}
        if url.endswith("/api/days"):
            return {"written": len(body["days"]), "prs_to_check": 1, "not_readable": 3,
                    "not_readable_owners": ["Acme"], "install_url": "https://github.com/apps/t/installations/new"}
        return {}

    gists = []
    monkeypatch.setattr(server, "_request", fake_request)
    monkeypatch.setattr(github, "viewer_login", lambda: "dev")
    monkeypatch.setattr(github, "create_secret_gist", lambda f, c, d: gists.append((f, c)) or "g1")
    monkeypatch.setattr(github, "delete_gist", lambda gid: gists.append(("deleted", gid)))
    assert main(["link"]) == 0
    out = capsys.readouterr().out
    assert "1 of 1 day rows sent, 1 PRs to check" in out
    assert "3 PRs are in repositories" in out and "(Acme)" in out and "apps/t/installations/new" in out
    assert gists == [("tokstats-link.txt", "tokstats-link-abc\n"), ("deleted", "g1")]
    assert server.link_config()["token"] == "tsk_x"
    assert oct(paths.config_path().stat().st_mode)[-3:] == "600"
    put = [c for c in calls if c[1] == "api/days"]
    assert len(put) == 1 and put[0][3] == "tsk_x" and len(put[0][2]["days"]) == 1
    # nothing changed: nothing to send
    assert server.upload()["sent"] == 0
    assert main(["unlink", "--delete"]) == 0
    assert calls[-1][:2] == ("DELETE", "api/me")
    assert "link" not in paths.load_config()


def _fake_gh(prs):
    """A fake `gh`: the signed-in user is dev; `prs` maps a PR number of dev/shop to its GraphQL result."""
    import re as _re

    def gh(args, stdin=None):
        if args[:2] == ["api", "user"]:
            return 0, "dev\n", ""
        if args[:2] == ["api", "graphql"]:
            q = args[-1]
            data = {}
            for alias, number in _re.findall(r"(p\d+): repository\(owner: \"dev\", name: \"shop\"\) \{ pullRequest\(number: (\d+)\)", q):
                pr = prs.get(int(number))
                data[alias] = {"pullRequest": pr} if pr else None
            return 0, json.dumps({"data": data}), ""
        raise AssertionError(args)

    return gh


def test_verify_counts_other_logins_and_takes_unreadable_prs_from_the_server(env, monkeypatch, capsys):
    from tokstats import github, server

    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    url = "https://github.com/dev/shop/pull/7"
    merged_by_work = {"state": "MERGED", "merged": True, "mergedAt": "2026-11-20T10:00:00Z", "author": {"login": "Dev-Work"}}
    monkeypatch.setattr(github, "_gh", _fake_gh({7: merged_by_work}))
    assert github.verify([url])["merged_by_viewer"] == 0
    assert report.compute(store.load())["outcomes"]["merged_prs_verified"] == 0

    paths.save_other_logins(["dev-work"])
    v = github.verify([url])
    assert v["authors"] == ["dev", "dev-work"] and v["merged_by_viewer"] == 1
    s = report.compute(store.load())
    assert s["outcomes"]["merged_prs_verified"] == 1 and s["outcomes"]["github_other_logins"] == ["dev-work"]
    assert main(["report"]) == 0
    out = capsys.readouterr().out
    assert "author dev +1 other login," in out and "dev-work" not in out

    # gh cannot read the PR (a private repository of an employer): the linked host takes the server's check.
    monkeypatch.setattr(github, "_gh", _fake_gh({}))
    assert github.verify([url], force=True)["merged_by_viewer"] == 0
    cfg = paths.load_config()
    cfg["link"] = {"server": "https://t", "login": "dev", "token": "tsk_x"}
    paths.save_config(cfg)
    asked = []

    def fake_request(method, u, body=None, token=None, timeout=60):
        asked.append((method, u, token))
        return {"prs": [{"url": url, "state": "MERGED", "merged": True, "author": "dev-work", "merged_at": "2026-11-20T10:00:00Z"}]}

    monkeypatch.setattr(server, "_request", fake_request)
    v = github.verify([url], force=True)
    assert asked == [("GET", "https://t/api/prs", "tsk_x")]
    assert v["merged_by_viewer"] == 1 and v["from_server"] == 1
    assert paths.read_json(paths.home() / "prs.json", {})["prs"][url]["source"] == "server"


def test_logins_add_prove_list_remove(env, monkeypatch, capsys):
    from tokstats import github, server

    # Not linked: a local list for the local report only.
    assert main(["logins", "add", "dev-work"]) == 0
    assert "no proof is necessary" in capsys.readouterr().out
    assert paths.other_logins() == ["dev-work"]
    assert main(["logins", "add", "not a login"]) == 1
    assert main(["logins", "remove", "dev-work"]) == 0
    assert paths.other_logins() == []

    calls = []

    def fake_request(method, url, body=None, token=None, timeout=60):
        path = url.split("://", 1)[1].split("/", 1)[1]
        calls.append((method, path, body, token))
        if path == "api/logins" and method == "POST":
            return {"id": "i9", "code": "tokstats-login-xyz", "file": "tokstats-link.txt", "login": body["login"], "expires_in": 600}
        if path == "api/logins/finish":
            return {"login": "dev-work", "owner": "dev", "logins": ["dev-work"]}
        if path == "api/logins" and method == "GET":
            return {"logins": ["dev-work"]}
        if path == "api/logins/dev-work" and method == "DELETE":
            return {"removed": "dev-work", "logins": []}
        if path == "api/days":
            return {"written": len(body["days"]), "logins": ["dev-work"]}
        raise AssertionError(path)

    monkeypatch.setattr(server, "_request", fake_request)
    cfg = paths.load_config()
    cfg["link"] = {"server": "https://tokstats.dev", "login": "dev", "token": "tsk_x"}
    paths.save_config(cfg)

    assert main(["logins", "add", "dev-work"]) == 0
    out = capsys.readouterr().out
    assert "tokstats logins prove i9:tokstats-login-xyz\n" in out and "--server" not in out
    assert calls[-1] == ("POST", "api/logins", {"login": "dev-work"}, "tsk_x")
    assert paths.other_logins() == []  # only after the proof

    # On the other computer: gh is signed in as dev-work; it needs no link.
    gists = []
    monkeypatch.setattr(github, "create_secret_gist", lambda f, c, d: gists.append((f, c)) or "g9")
    monkeypatch.setattr(github, "delete_gist", lambda gid: gists.append(("deleted", gid)))
    assert main(["logins", "prove", "bad"]) == 1
    assert main(["logins", "prove", "i9:tokstats-login-xyz"]) == 0
    assert "dev-work is now an account of the page of dev" in capsys.readouterr().out
    assert gists == [("tokstats-link.txt", "tokstats-login-xyz\n"), ("deleted", "g9")]
    assert calls[-1] == ("POST", "api/logins/finish", {"id": "i9", "gist_id": "g9"}, None)

    # The next upload brings the list to the linked host.
    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    server.upload()
    assert paths.other_logins() == ["dev-work"]
    assert main(["logins"]) == 0
    assert "dev-work (its merged PRs count on https://tokstats.dev)" in capsys.readouterr().out
    assert main(["logins", "remove", "dev-work"]) == 0
    assert calls[-1][:2] == ("DELETE", "api/logins/dev-work")
    assert paths.other_logins() == []


def test_case_effort_and_excerpt_use_only_the_work_for_the_pr(env):
    from tokstats import cases

    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    ds = store.load()
    url = "https://github.com/dev/shop/pull/7"
    e = cases.effort(ds, url)
    assert e == {"minutes": 5, "prompts": 1, "tool_calls": 2, "tests": 1, "sessions": 1}
    text = cases.excerpt(ds, url)
    assert "ME: add a checkout page" in text and "CLAUDE: ok" in text
    assert "local-command" not in text and "pytest" not in text  # no tool calls, no meta lines


def test_case_draft_file_round_trip_and_checks():
    from tokstats import cases

    story = {"problem": "p" * 30, "hard_part": "h" * 30, "result": "r\n\nsecond paragraph here"}
    text = cases.to_file_text("https://github.com/dev/shop/pull/7", "Title", story)
    assert cases.from_file_text(text + "\n# a comment\n") == story
    cases.check_story(story)
    with pytest.raises(RuntimeError, match="The result has"):
        cases.check_story(dict(story, result="short"))


def test_case_add_asks_claude_and_sends_the_story(env, monkeypatch, capsys):
    import subprocess

    from tokstats import cases, server

    _write_session(env, "s1", "2026-11-20")
    archive.collect_local()
    url = "https://github.com/dev/shop/pull/7"
    paths.save_config(dict(paths.load_config(), link={"server": "https://t", "login": "dev", "token": "tsk_x"}))
    sent = []

    def fake_api(method, path, body=None, auth=True):
        if path == "/api/prs":
            return {"prs": [{"url": url, "state": "MERGED", "merged": True, "author": "dev", "facts": None}]}
        if path == "/api/cases" and method == "GET":
            return {"cases": []}
        sent.append(body)
        return {"cases": body["cases"]}

    claude_input = []

    def fake_run(cmd, **kw):
        if cmd[0] == "claude":
            claude_input.append((cmd, kw["input"]))
            out = json.dumps({"problem": "Checkout was one slow request for big carts.",
                              "hard_part": "Splitting it without breaking old clients.",
                              "result": "Checkout got reliable and is tested now."})
            return subprocess.CompletedProcess(cmd, 0, "Here it is:\n" + out, "")
        return subprocess.CompletedProcess(cmd, 0, json.dumps({"title": "Split checkout", "body": "desc"}), "")

    monkeypatch.setattr(server, "_api", fake_api)
    monkeypatch.setattr(subprocess, "run", fake_run)  # claude -p and gh pr view
    assert main(["case", "add", url, "--yes"]) == 0
    cmd, prompt = claude_input[0]
    assert "--no-session-persistence" in cmd and cmd[cmd.index("--tools") + 1] == ""
    assert "ME: add a checkout page" in prompt and "PR title: Split checkout" in prompt
    case = sent[0]["cases"][0]
    assert case["url"] == url and case["problem"].startswith("Checkout was one slow")
    assert case["effort"]["prompts"] == 1
    assert "Saved. Your page has 1 case studies" in capsys.readouterr().out
    # a PR that is not a merged PR of the person is refused before anything is sent
    assert main(["case", "add", "https://github.com/dev/shop/pull/99", "--yes"]) == 1
    assert len(sent) == 1


def test_team_setup_asks_for_the_webhook_only_for_a_new_team(env, monkeypatch, capsys):
    from tokstats import server

    paths.save_config(dict(paths.load_config(), link={"server": "https://t", "login": "dev", "token": "tsk_x"}))
    calls = []
    teams = {}

    def fake_api(method, path, body=None, auth=True, timeout=60):
        calls.append((method, path, body))
        if method == "GET":
            if "acme" not in teams:
                raise RuntimeError("GET %s: acme has no team setup; run `tokstats team setup acme`" % path)
            return teams["acme"]
        if method == "PUT":
            t = {"org": "acme", "admin": "dev", "channel": body.get("channel", "#tech"), "webhook": "set",
                 "settings": dict({"post_hour": 8, "ai_bots": ["claude"], "ai_marker": "AI review",
                                   "risky": ["database"]}, **body["settings"]),
                 "last_post_week": None, "last_error": None}
            teams["acme"] = t
            return t
        if path.endswith("/preview"):
            return {"text": "*Checked before the merge: 80%*", "sent": False}
        if path.endswith("/post"):
            return {"text": "*Checked before the merge: 80%*", "sent": True}
        if path.endswith("/refresh"):  # 1 week for each request here
            weeks = ["2026-12-14", "2026-12-07"]
            i = body["from"]
            return {"org": "acme", "weeks": [weeks[i]], "next": i + 1 if i + 1 < body["weeks"] else None}
        if path.endswith("/screen"):
            return {"screen": False} if body.get("off") else {"screen": True, "url": "https://t/t/acme/k3y"}
        return {"deleted": True}

    monkeypatch.setattr(server, "_api", fake_api)
    monkeypatch.setenv("TOKSTATS_SLACK_WEBHOOK", "https://hooks.slack.com/services/T/B/x")
    assert main(["team", "setup", "acme", "--channel", "#tech", "--hour", "9", "--ai-bot", "coderabbitai"]) == 0
    put = [c for c in calls if c[0] == "PUT"][0][2]
    assert put["slack_webhook"].endswith("/x") and put["settings"] == {"post_hour": 9, "ai_bots": ["coderabbitai"]}
    out = capsys.readouterr().out
    assert "every Monday at 09:00 UTC to #tech" in out and "hooks.slack.com" not in out
    # Again: the webhook stays, unless --new-webhook
    assert main(["team", "setup", "acme", "--hour", "7"]) == 0
    assert "slack_webhook" not in [c for c in calls if c[0] == "PUT"][1][2]
    assert main(["team", "preview", "acme"]) == 0
    assert "80%" in capsys.readouterr().out
    assert main(["team", "post", "acme", "--yes"]) == 0
    assert "Posted to Slack." in capsys.readouterr().out
    assert main(["team", "setup", "acme", "--no-slack"]) == 0
    assert [c for c in calls if c[0] == "PUT"][2][2]["slack_webhook"] is None
    assert main(["team", "screen", "acme"]) == 0
    assert "https://t/t/acme/k3y" in capsys.readouterr().out
    assert main(["team", "refresh", "acme", "--weeks", "2"]) == 0
    assert "Computed again: 2026-12-14, 2026-12-07" in capsys.readouterr().out
    assert main(["team", "screen", "acme", "--off"]) == 0
    assert "stopped" in capsys.readouterr().out
    assert main(["team", "remove", "acme", "--yes"]) == 0
    assert main(["team", "setup", "not a login"]) == 1
