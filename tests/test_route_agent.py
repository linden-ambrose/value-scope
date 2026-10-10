"""Tests for scripts/route_agent.py. Everything is mocked: no network, no real .cache/.

The representative-task cases below are POLICY EXPECTATIONS on MOCKED GLiDE
responses. They say nothing about what the real Fastino service would return.
"""
from __future__ import annotations

import json
import threading
import time
import urllib.error
from email.message import Message

import pytest

import route_agent as ra
from conftest import REPO_ROOT

KEY = "sk-test-SECRET-123"


def meta(**kw):
    base = {"summary": "do a thing", "type": "worker_feature", "components": ["worker-api"]}
    base.update(kw)
    return ra.normalize_meta(base)


class Fake:
    """Mock transport. `answers` maps question -> choice (defaults: first allowed option)."""

    def __init__(self, answers=None, conf=0.9, errors=None, delay=0.0):
        self.answers, self.conf, self.errors = answers or {}, conf, list(errors or [])
        self.calls, self.delay, self.active, self.peak = [], delay, 0, 0
        self.lock = threading.Lock()

    def __call__(self, payload, api_key, timeout):
        with self.lock:
            self.calls.append((payload, api_key, timeout))
            self.active += 1
            self.peak = max(self.peak, self.active)
        try:
            time.sleep(self.delay)
            if self.errors:
                e = self.errors.pop(0)
                if e:
                    raise e
            ans = {}
            for q, spec in payload["questions"].items():
                choice = self.answers.get(q, next(iter(spec["criteria"])))
                c = self.conf.get(q, 0.9) if isinstance(self.conf, dict) else self.conf
                ans[q] = {"type": "choice", "choice": choice, "probabilities": {}, **({} if c is None else {"confidence": c})}
            return {"answers": ans, "usage": {"input_tokens": 400, "output_tokens": 5}, "token_usage": 405}
        finally:
            with self.lock:
                self.active -= 1


@pytest.fixture
def ctx(tmp_path):
    t = [1_000_000.0]
    c = ra.Ctx(api_key=KEY, cache_path=tmp_path / "g" / "cache.json", log_path=tmp_path / "g" / "log.jsonl",
               now=lambda: t[0], sleep=lambda s: c.slept.append(s))
    c.slept, c.clock = [], t
    return c


def route(m, ctx, fake):
    ctx.transport = fake
    return ra.route_many([m], ctx)[0]


# (1) request construction
def test_request_shape_and_header(monkeypatch):
    plan = ra.plan_for(meta())
    p = plan["payload"]
    assert set(p) == {"model", "state", "questions"} and p["model"] == "fastino/GLiDE"
    assert list(p["questions"]) == ["specialist", "model", "execution", "escalation"]
    assert all(q["type"] == "choice" and 2 <= len(q["criteria"]) <= 255 for q in p["questions"].values())
    seen = {}

    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, *a): return b'{"answers":{}}'

    def fake_urlopen(req, timeout):
        seen["h"], seen["url"], seen["t"] = dict(req.header_items()), req.full_url, timeout
        return Resp()

    monkeypatch.setattr(ra, "urlopen", fake_urlopen)
    ra.call_glide(p, KEY, 7)
    assert seen["h"]["X-api-key"] == KEY and seen["h"]["Content-type"] == "application/json"
    assert seen["url"] == ra.API_URL and seen["t"] == 7
    assert "Authorization" not in seen["h"]
    assert KEY not in json.dumps(p)


# (2) parsing all four decisions
def test_parse_four_decisions(ctx):
    r = route(meta(), ctx, Fake({"specialist": "data-developer", "model": "sonnet",
                                 "execution": "sequential", "escalation": "retry_same_model"}))
    assert (r["specialist"], r["model"], r["execution"], r["escalation"], r["source"]) == (
        "data-developer", "sonnet", "sequential", "retry_same_model", "glide")


# (3-6) invalid choices -> fallback
@pytest.mark.parametrize("q,bad", [("model", "fable"), ("model", "gpt"), ("specialist", "qa-bot"),
                                   ("execution", "swarm"), ("escalation", "pray"), ("model", None)])
def test_invalid_choice_falls_back(ctx, q, bad):
    r = route(meta(), ctx, Fake({q: bad}))
    assert r["source"] == "fallback" and "fallback:invalid_response" in r["warn"]
    assert r["model"] in ra.TIERS and r["specialist"] in ra.SPECIALISTS
    assert ctx.transport.calls and len(ctx.transport.calls) == 1


def test_missing_answer_falls_back(ctx):
    f = lambda p, k, t: {"answers": {"model": {"choice": "haiku"}}}  # noqa: E731
    assert route(meta(), ctx, f)["source"] == "fallback"


# (7) confidence
def test_confidence_passthrough_null_and_low_margin(ctx):
    r = route(meta(), ctx, Fake(conf={"model": 0.95, "execution": 0.05, "specialist": None, "escalation": 0.5}))
    assert r["confidence"] == {"specialist": None, "model": 0.95, "execution": 0.05, "escalation": 0.5}
    assert "low_margin:execution" in r["warn"]
    r2 = route(meta(type="other"), ctx, Fake(conf=0.9))
    assert not [w for w in r2["warn"] if w.startswith("low_margin")]


def test_fallback_confidence_is_null(ctx):
    ctx.api_key = None
    assert ra.route_many([meta()], ctx)[0]["confidence"] == dict.fromkeys(ra.QUESTIONS)


# (8) compact metadata
def test_payload_size_ceiling_and_truncation():
    m = ra.normalize_meta({"summary": "s" * 5000, "context": "c" * 5000, "type": "cross_component",
                           "components": list(ra.OWNER), "failure": {"kind": "qa_fail", "attempts": 3,
                           "model_used": "sonnet", "summary": "f" * 999}, "blockers": ["permission"]})
    assert len(m["summary"]) == 300 and len(m["context"]) == 600 and len(m["failure"]["summary"]) == 200
    m["blockers"] = []
    assert len(json.dumps(ra.plan_for(m)["payload"], separators=(",", ":")).encode()) < 4500


def test_state_only_whitelisted_fields():
    st = ra.plan_for(meta())["payload"]["state"]
    assert set(st) <= {"summary", "type", "components", "complexity", "risk", "contracts", "dependencies",
                       "testability", "role", "failure", "blockers", "context", "fixed"}


@pytest.mark.parametrize("bad", [{"extra": 1}, {"type": "wizardry"}, {"components": ["moon"]},
                                 {"risk": "extreme"}, {"failure": {"kind": "boom"}},
                                 {"failure": {"kind": "env", "model_used": "fable"}},
                                 {"failure": {"attempts": True}}, {"blockers": ["vibes"]}, {"summary": ""}])
def test_bad_meta_rejected(bad):
    with pytest.raises(ra.MetaError):
        ra.normalize_meta({"summary": "x", **bad} if "summary" not in bad else bad)


def test_cli_bad_meta_exit2_no_echo(capsys, monkeypatch):
    monkeypatch.setenv("FASTINO_API_KEY", KEY)
    assert ra.main(["x", "--meta", '{"type":"SECRETVALUE"}']) == 2
    out = capsys.readouterr()
    assert "SECRETVALUE" not in out.err + out.out and KEY not in out.err + out.out


# (9) secrets
def test_no_secret_leak(ctx, capsys, tmp_path):
    ctx.api_key = KEY
    route(meta(), ctx, Fake(errors=[ra.GlideError("http_500")]))
    blob = (ctx.log_path.read_text() + ctx.cache_path.read_text() if ctx.cache_path.exists() else ctx.log_path.read_text())
    assert KEY not in blob
    try:
        ra.call_glide({"a": 1}, KEY, 1)
    except Exception as e:  # network blocked by conftest or mocked urlopen
        assert KEY not in repr(e) and KEY not in str(e)


def test_http_error_text_has_no_body(monkeypatch):
    def boom(req, timeout):
        raise urllib.error.HTTPError(ra.API_URL, 401, "bad key " + KEY, Message(), None)
    monkeypatch.setattr(ra, "urlopen", boom)
    with pytest.raises(ra.GlideError) as ei:
        ra.call_glide({}, KEY, 1)
    assert str(ei.value) == "http_401" and ei.value.__cause__ is None


# (10, 18) cache hit
def test_cache_hit_zero_calls_and_no_redundant_routing(ctx):
    f = Fake()
    r1 = route(meta(summary="first wording"), ctx, f)
    r2 = route(meta(summary="different wording, same routing facts"), ctx, f)
    assert len(f.calls) == 1 and r1["source"] == "glide" and r2["source"] == "cache"
    assert {k: r1[k] for k in ("model", "specialist")} == {k: r2[k] for k in ("model", "specialist")}


# (11) invalidation
def test_cache_invalidations(ctx, monkeypatch):
    f = Fake()
    route(meta(), ctx, f)
    route(meta(failure={"kind": "qa_fail", "attempts": 1, "model_used": "haiku"}), ctx, f)
    assert len(f.calls) == 2  # failure signature changed
    route(meta(failure={"kind": "qa_fail", "attempts": 1, "model_used": "haiku", "summary": "other text"}), ctx, f)
    assert len(f.calls) == 2  # summary text is not in the key
    monkeypatch.setattr(ra, "POLICY_VERSION", "changed")
    route(meta(), ctx, f)
    assert len(f.calls) == 3
    monkeypatch.undo()
    ctx.use_cache = False
    route(meta(), ctx, f)
    assert len(f.calls) == 4
    ctx.use_cache = True
    route(meta(), ctx, f)
    assert len(f.calls) == 4  # --no-cache run refreshed the entry


def test_clear_cache_cli(tmp_path, monkeypatch):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    ra.save_cache(tmp_path / "routing_cache.json", {"k": {"t": 1, "a": {}}})
    assert ra.main(["--clear-cache"]) == 0
    assert json.loads((tmp_path / "routing_cache.json").read_text()) == {}


def test_corrupt_cache_handled(ctx):
    ctx.cache_path.parent.mkdir(parents=True)
    ctx.cache_path.write_text("{not json")
    f = Fake()
    r = route(meta(), ctx, f)
    assert "cache_corrupt" in r["warn"] and r["source"] == "glide"
    assert route(meta(), ctx, f)["source"] == "cache" and len(f.calls) == 1


def test_ttl_expiry_and_eviction(ctx):
    f = Fake()
    route(meta(), ctx, f)
    ctx.clock[0] += ra.TTL_S - 1
    assert route(meta(), ctx, f)["source"] == "cache"
    ctx.clock[0] += 2
    assert route(meta(), ctx, f)["source"] == "glide" and len(f.calls) == 2
    ra.save_cache(ctx.cache_path, {str(i): {"t": i, "a": {}} for i in range(ra.MAX_ENTRIES + 5)})
    kept = json.loads(ctx.cache_path.read_text())
    assert len(kept) == ra.MAX_ENTRIES and "0" not in kept and str(ra.MAX_ENTRIES + 4) in kept


def test_fallback_not_cached(ctx):
    route(meta(), ctx, Fake(errors=[ra.GlideError("timeout")]))
    assert not ctx.cache_path.exists()


# (12, 13) errors and retries
def test_timeout_falls_back_no_repeat(ctx):
    f = Fake(errors=[ra.GlideError("timeout"), ra.GlideError("timeout")])
    r = route(meta(), ctx, f)
    assert r["source"] == "fallback" and "fallback:timeout" in r["warn"] and len(f.calls) == 1


def test_429_short_retry_after_retries_once_then_falls_back(ctx):
    f = Fake(errors=[ra.GlideError("http_429", 2), ra.GlideError("http_429", 2)])
    r = route(meta(), ctx, f)
    assert len(f.calls) == 2 and ctx.slept == [2] and "fallback:http_429" in r["warn"]


def test_retry_succeeds(ctx):
    f = Fake(errors=[ra.GlideError("http_503", 1)])
    assert route(meta(), ctx, f)["source"] == "glide" and len(f.calls) == 2


@pytest.mark.parametrize("err", [ra.GlideError("http_429", 6), ra.GlideError("http_429"), ra.GlideError("http_425"),
                                 ra.GlideError("http_425", 60), ra.GlideError("http_503")])
def test_long_or_unknown_wait_no_retry(ctx, err):
    f = Fake(errors=[err])
    r = route(meta(), ctx, f)
    assert len(f.calls) == 1 and r["source"] == "fallback" and ctx.slept == []


@pytest.mark.parametrize("code", [400, 401, 402, 403, 404, 422])
def test_non_retryable(ctx, code):
    f = Fake(errors=[ra.GlideError(f"http_{code}", 1)])
    r = route(meta(), ctx, f)
    assert len(f.calls) == 1 and f"fallback:http_{code}" in r["warn"]


def test_retry_after_header_parsed():
    h = Message()
    h["Retry-After"] = "3"
    assert ra._retry_after(urllib.error.HTTPError("u", 429, "m", h, None)) == 3.0
    assert ra._retry_after(urllib.error.HTTPError("u", 429, "m", Message(), None)) is None


def test_exit_code_zero_on_fallback(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    assert ra.main(["Tweak config", "--type", "config_change"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["source"] == "fallback" and "fallback:no_key" in out["warn"]


# (14) contract with Claude Code / agent files
def test_router_outputs_match_claude_agent_contract():
    names = {p.stem for p in (REPO_ROOT / ".claude" / "agents").glob("*.md")} | {"overseer", "qa"}
    assert set(ra.SPECIALISTS) <= names
    assert set(ra.MODELS) == {"haiku", "sonnet", "opus"}
    for t in ra.TYPES:
        spec, model = ra.FALLBACK[t]
        assert spec.lstrip("?") in names and model in {"haiku", "sonnet", "opus"}


# fallback table
@pytest.mark.parametrize("t", ra.TYPES)
def test_fallback_covers_every_type_and_validates(t):
    d = ra.fallback_decisions(meta(type=t, components=[]))
    assert d["specialist"] in ra.SPECIALISTS and d["model"] in ra.MODELS
    assert d["execution"] in ra.EXECUTIONS and d["escalation"] in ra.ESCALATIONS
    w = []
    ra.apply_guards(meta(type=t), d, w)
    assert d["model"] in ra.MODELS


def test_fallback_specifics():
    assert ra.fallback_decisions(meta(type="ui_component"))["specialist"] == "frontend-developer"
    assert ra.fallback_decisions(meta(type="nutrition_logic", complexity="high", risk="high"))["model"] == "opus"
    d = ra.fallback_decisions(meta(type="provider_integration", components=["provider-nutrition"]))
    assert d["specialist"] == "nutrition-developer"
    d = ra.fallback_decisions(meta(contracts="frozen", components=["web", "worker-api"]))
    assert d["execution"] == "parallel"


# guards
def test_model_floor_and_risk_elevation(ctx):
    for t in ra.FLOOR_TYPES:
        r = route(meta(type=t), ctx, Fake({"model": "haiku"}))
        assert r["model"] == "sonnet", t
    r = route(meta(type="ui_component", risk="high", components=["web"]), ctx, Fake({"model": "haiku"}))
    assert r["model"] == "sonnet" and "risk_high_haiku_elevated" in r["warn"]
    r = route(meta(type="architecture", risk="high"), ctx, Fake({"model": "opus"}))
    assert r["model"] == "opus"
    r = route(meta(type="architecture", complexity="high"), ctx, Fake({"model": "haiku"}))
    assert r["model"] != "haiku"


# (15, 16) parallel safety and sequential dependency
def test_parallel_validation(ctx):
    ok = route(meta(contracts="frozen", components=["web", "worker-api"]), ctx, Fake({"execution": "parallel"}))
    assert ok["execution"] == "parallel"
    for kw, why in [({"contracts": "unsettled"}, "contracts_unsettled"), ({"contracts": "not_applicable"}, "contracts_unsettled"),
                    ({"contracts": "frozen", "dependencies": "upstream"}, "dependencies"),
                    ({"contracts": "frozen", "dependencies": "file_overlap"}, "dependencies")]:
        r = route(meta(**kw), ctx, Fake({"execution": "parallel"}))
        assert r["execution"] == "sequential" and f"parallel_downgraded:{why}" in r["warn"]
    r = route(meta(type="worker_feature", contracts="frozen"), ctx, Fake({"execution": "single_agent"}))
    assert r["execution"] == "single_agent"


def test_d1_migration_dependency_sequential(ctx):
    r = route(meta(type="d1_schema_or_migration", components=["d1", "worker-api"], dependencies="upstream",
                   contracts="frozen"), ctx, Fake({"specialist": "data-developer", "model": "sonnet", "execution": "parallel"}))
    assert r["execution"] == "sequential" and r["specialist"] == "data-developer"


# (17) escalation
def fail(kind, attempts=2, used="sonnet"):
    return {"kind": kind, "attempts": attempts, "model_used": used}


def test_escalation_rules(ctx):
    f = Fake({"escalation": "retry_same_model", "model": "sonnet"})
    assert route(meta(failure=fail("qa_fail")), ctx, f)["escalation"] == "upgrade_model"
    assert route(meta(failure=fail("test_fail", 3)), ctx, f)["escalation"] == "upgrade_model"
    r = route(meta(failure=fail("qa_fail", 2, "haiku")), ctx, f)
    assert r["escalation"] == "upgrade_model" and r["model"] == "sonnet"
    r = route(meta(failure=fail("qa_fail", 2, "sonnet")), ctx, f)
    assert r["model"] == "opus"
    assert route(meta(failure=fail("qa_fail", 1)), ctx, f)["escalation"] == "retry_same_model"
    f2 = Fake({"escalation": "upgrade_model"})
    assert route(meta(failure=fail("env")), ctx, f2)["escalation"] == "retry_same_model"
    assert route(meta(failure=fail("ambiguity", 1)), ctx, f2)["escalation"] == "request_clarification"
    r = route(meta(failure=fail("qa_fail", 3, "opus")), ctx, Fake({"escalation": "upgrade_model"}))
    assert r["escalation"] == "blocked" and "no_higher_model" in r["warn"]


def test_blocked_without_transport(ctx):
    for m in (meta(blockers=["credential"]), meta(failure=fail("permission_denied", 1))):
        f = Fake()
        r = route(m, ctx, f)
        assert r["escalation"] == "blocked" and not f.calls
    r = route(meta(blockers=["approval"]), ctx, Fake())
    assert r["source"] == "fixed"


# (20) fixed decisions and QA
def test_qa_role_and_fixed_questions(ctx):
    f = Fake({"execution": "parallel"})
    r = route(meta(role="qa", contracts="frozen"), ctx, f)
    assert r["specialist"] == "qa" and r["execution"] != "parallel"
    assert "specialist" not in f.calls[0][0]["questions"]
    f = Fake()
    r = route(meta(specialist="frontend-developer", model="opus", execution="sequential"), ctx, f)
    assert list(f.calls[0][0]["questions"]) == ["escalation"]
    assert (r["specialist"], r["model"], r["execution"]) == ("frontend-developer", "opus", "sequential")
    f = Fake()
    r = route(meta(specialist="qa", model="haiku", execution="single_agent", failure=fail("env")), ctx, f)
    assert r["source"] == "fixed" and not f.calls


# representative tasks (mocked policy expectations)
@pytest.mark.parametrize("m,answers,expect", [
    (dict(type="ui_component", components=["web"], complexity="low", testability="deterministic"),
     {"specialist": "frontend-developer", "model": "haiku", "execution": "single_agent"}, ("frontend-developer", "haiku")),
    (dict(type="repo_inspection", components=["tooling"], complexity="low"),
     {"specialist": "overseer", "model": "haiku"}, ("overseer", "haiku")),
    (dict(type="worker_feature"), {"specialist": "platform-developer", "model": "sonnet"}, ("platform-developer", "sonnet")),
    (dict(type="nutrition_logic", risk="high", complexity="high", components=["nutrition-domain"]),
     {"specialist": "nutrition-developer", "model": "haiku"}, ("nutrition-developer", "sonnet")),
    (dict(type="nutrition_logic", risk="high", complexity="high", components=["nutrition-domain"]),
     {"specialist": "nutrition-developer", "model": "opus"}, ("nutrition-developer", "opus")),
])
def test_representative_tasks(ctx, m, answers, expect):
    r = route(meta(**m), ctx, Fake(answers))
    assert (r["specialist"], r["model"]) == expect


def test_representative_parallel_clarification_and_upgrade(ctx):
    r = route(meta(contracts="frozen", components=["web", "worker-api"], testability="deterministic"), ctx,
              Fake({"execution": "parallel"}))
    assert r["execution"] == "parallel"
    r = route(meta(type="other"), ctx, Fake({"escalation": "request_clarification"}))
    assert r["escalation"] == "request_clarification"
    r = route(meta(type="debugging", failure=fail("test_fail", 2)), ctx, Fake({"escalation": "retry_same_model"}))
    assert r["escalation"] == "upgrade_model"


# (19) batch
def test_batch_dedupe_concurrency_order(ctx):
    metas = [meta(type="ui_component", components=["web"], summary="a"),
             meta(type="ui_component", components=["web"], summary="b"),  # same key as 0
             *[meta(type="other", components=[], complexity=c, risk=r, summary=f"{c}{r}")
               for c in ("low", "medium", "high") for r in ("low", "normal", "high")],
             meta(type="worker_feature", components=["worker-api"], summary="z")]
    f = Fake(delay=0.05)
    ctx.transport = f
    out = ra.route_many(metas, ctx)
    assert len(out) == len(metas) == 12
    assert len(f.calls) == 11 and f.peak <= 3
    assert [r["source"] for r in out[:2]] == ["glide", "cache"]
    assert out[1]["key"] == out[0]["key"] and out[-1]["key"] == ra.plan_for(metas[-1])["key"][:12]
    assert out[0]["conflicts_with"] == [1] and "conflicts_with" not in out[2]


def test_batch_overlap_forces_sequential(ctx):
    a = meta(contracts="frozen", components=["web", "worker-api"], summary="a")
    b = meta(contracts="frozen", components=["worker-api", "d1"], summary="b")
    c = meta(contracts="frozen", components=["provider-amazon", "web"], summary="c", type="refactor_small")
    ctx.transport = Fake({"execution": "parallel"})
    out = ra.route_many([a, b], ctx)
    assert [r["execution"] for r in out] == ["sequential"] * 2 and out[0]["conflicts_with"] == [1]
    d = meta(contracts="frozen", components=["provider-amazon", "docs"], summary="d")
    out = ra.route_many([d, a], ctx)
    assert out[0]["execution"] == "parallel" and "conflicts_with" not in out[0] and c


def test_batch_cli_limits(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    f = tmp_path / "b.json"
    f.write_text(json.dumps([{"summary": "x"}] * 13))
    assert ra.main(["--batch", str(f)]) == 2
    f.write_text(json.dumps([{"summary": "x"}, {"summary": "y", "type": "ui_component", "components": ["web"]}]))
    assert ra.main(["--batch", str(f)]) == 0
    assert len(json.loads(capsys.readouterr().out)) == 2


# dry-run
def test_dry_run_no_network_no_key(capsys, monkeypatch):
    monkeypatch.setattr(ra, "call_glide", lambda *a: pytest.fail("network"))
    assert ra.main(["Add spinner", "--dry-run", "--type", "ui_component", "--role", "developer"]) == 0
    p = json.loads(capsys.readouterr().out)
    assert set(p) == {"model", "state", "questions"} and p["model"] == "fastino/GLiDE"


# metrics
def test_metrics_line_has_no_text(ctx):
    route(meta(summary="TOPSECRETTASKTEXT", context="CTXSECRET"), ctx, Fake())
    log = ctx.log_path.read_text()
    row = json.loads(log.splitlines()[0])
    assert "TOPSECRETTASKTEXT" not in log and "CTXSECRET" not in log and KEY not in log
    assert row["kind"] == "routing" and row["source"] == "glide" and row["input_tokens"] == 400
    assert row["est_cost_usd"] == pytest.approx(400 * 0.15 / 1e6) and len(row["key"]) == 12
    assert set(row["decisions"]) == {"model", "specialist", "execution", "escalation"}


def test_log_rotation(ctx):
    ctx.log_path.parent.mkdir(parents=True)
    ctx.log_path.write_text("".join(json.dumps({"i": i, "pad": "x" * 100}) + "\n" for i in range(11000)))
    assert ctx.log_path.stat().st_size > ra.LOG_MAX_BYTES
    ra.log_line(ctx, {"i": "new"})
    lines = ctx.log_path.read_text().splitlines()
    assert 5000 < len(lines) < 6000 and json.loads(lines[-1])["i"] == "new"


def test_stats_empty_and_populated(ctx, monkeypatch, tmp_path, capsys):
    s = ra.stats(ctx)
    assert s["routings"] == 0 and s["mean_latency_ms"] == "n/a" and s["claude_tokens_per_qa_pass"] == "n/a"
    monkeypatch.setattr(ra, "CACHE_DIR", ctx.log_path.parent)
    f = Fake({"model": "sonnet"})
    route(meta(), ctx, f)
    route(meta(), ctx, f)
    ra.log_line(ctx, {"kind": "outcome", "qa": "PASS", "cycles": 1, "escalated": False})
    s = ra.stats(ctx)
    assert (s["routings"], s["glide_calls"], s["cache_hits"], s["models"]["sonnet"]) == (2, 1, 1, 2)
    assert s["qa"]["PASS"] == 1 and s["claude_tokens_per_qa_pass"] == "n/a" and s["escalation_rate"] == 0
    ra.log_line(ctx, {"kind": "outcome", "qa": "PASS", "cycles": 3, "escalated": True, "claude_tokens": 1000})
    s = ra.stats(ctx)
    assert s["claude_tokens_per_qa_pass"] == 500.0 and s["mean_cycles"] == 2.0
    assert ra.main(["--stats"]) == 0 and "routings" in capsys.readouterr().out


def test_record_outcome_cli(tmp_path, monkeypatch):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    assert ra.main(["--record-outcome", "abc123", "--qa", "FAIL", "--cycles", "2", "--escalated",
                    "--claude-tokens", "900", "--duration-s", "12.5"]) == 0
    row = json.loads((tmp_path / "routing_log.jsonl").read_text())
    assert row["kind"] == "outcome" and row["qa"] == "FAIL" and row["cycles"] == 2 and row["escalated"] is True
    with pytest.raises(SystemExit):
        ra.main(["--record-outcome", "not-hex!", "--qa", "PASS"])


def test_key_from_env_only(monkeypatch, tmp_path):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    seen = []
    monkeypatch.setattr(ra, "call_glide", lambda p, k, t: seen.append(k) or Fake()(p, k, t))
    monkeypatch.setenv("FASTINO_API_KEY", KEY)
    assert ra.main(["Add spinner", "--type", "ui_component"]) == 0
    assert seen == [KEY]
    assert "dotenv" not in open(ra.__file__).read()


# ---- correction cycle 1
def test_fixed_model_honoured_but_warned(ctx):
    r = route(meta(type="nutrition_logic", risk="high", model="haiku"), ctx, Fake())
    assert r["model"] == "haiku" and "fixed_haiku_with_risk_high" in r["warn"]
    r = route(meta(type="queue_consumer", model="haiku"), ctx, Fake())
    assert r["model"] == "haiku" and "fixed_model_below_floor:queue_consumer" in r["warn"]
    r = route(meta(type="ui_component", components=["web"], model="haiku"), ctx, Fake())
    assert r["model"] == "haiku" and not [w for w in r["warn"] if "fixed_" in w]
    r = route(meta(type="queue_consumer"), ctx, Fake({"model": "haiku"}))  # non-fixed unchanged
    assert r["model"] == "sonnet" and "model_floor:queue_consumer" in r["warn"]


def test_fixed_model_warn_in_cli_output(capsys, monkeypatch, tmp_path):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    assert ra.main(["x", "--model", "haiku", "--risk", "high", "--type", "nutrition_logic"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["model"] == "haiku" and "fixed_haiku_with_risk_high" in out["warn"]


def test_escalation_normalized_without_evidence(ctx):
    r = route(meta(), ctx, Fake({"escalation": "upgrade_model"}))
    assert r["escalation"] == "retry_same_model" and "escalation_normalized" in r["warn"]
    r = route(meta(type="other"), ctx, Fake({"escalation": "blocked"}))
    assert r["escalation"] == "request_clarification" and "escalation_normalized" in r["warn"]
    r = route(meta(failure={"kind": "none", "attempts": 0, "model_used": "sonnet"}), ctx, Fake({"escalation": "blocked"}))
    assert r["escalation"] == "request_clarification"


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf"), -0.1, 1.5, "0.5", True])
def test_confidence_must_be_finite_in_range(ctx, bad):
    r = route(meta(), ctx, Fake(conf={"model": bad}))
    assert r["confidence"]["model"] is None
    json.loads(json.dumps(r, allow_nan=False))
    assert not [w for w in r["warn"] if w == "low_margin:model"]


def test_cache_tampered_entries(ctx):
    f = Fake()
    route(meta(), ctx, f)
    key = next(iter(json.loads(ctx.cache_path.read_text())))
    good = json.loads(ctx.cache_path.read_text())[key]
    for t in ("abc", -5, ctx.clock[0] + 10_000, None, [1], True):
        ctx.cache_path.write_text(json.dumps({key: {**good, "t": t}}))
        n = len(f.calls)
        assert route(meta(), ctx, f)["source"] == "glide" and len(f.calls) == n + 1
    ctx.cache_path.write_text(json.dumps({"a": {"t": "x", "a": {}}, "b": {"t": None}}))
    ra.save_cache(ctx.cache_path, {str(i): {"t": "bad" if i % 2 else i, "a": {}} for i in range(ra.MAX_ENTRIES + 3)})
    assert len(json.loads(ctx.cache_path.read_text())) == ra.MAX_ENTRIES


def test_valid_entry_rejections_and_sanitizing():
    ask = ["model", "escalation"]
    ok = {"t": 1, "a": {"model": ["haiku", 0.5], "escalation": ["blocked", float("nan")]}}
    assert ra._valid_entry(ok, ask) == {"model": ["haiku", 0.5], "escalation": ["blocked", None]}
    assert ra._valid_entry({"a": {**ok["a"], "specialist": ["overseer", 0.1]}}, ask) is None  # extra key
    assert ra._valid_entry({"a": {"model": ok["a"]["model"]}}, ask) is None  # missing key
    assert ra._valid_entry({"a": {"model": ["fable", 0.5], "escalation": ["blocked", 1]}}, ask) is None
    assert ra._valid_entry({"a": {"model": ["haiku"], "escalation": ["blocked", 1]}}, ask) is None
    assert ra._valid_entry({"a": "x"}, ask) is None


def test_tampered_cache_choice_not_trusted(ctx):
    f = Fake()
    route(meta(), ctx, f)
    data = json.loads(ctx.cache_path.read_text())
    k = next(iter(data))
    data[k]["a"]["model"][0] = "gpt"
    ctx.cache_path.write_text(json.dumps(data))
    assert route(meta(), ctx, f)["source"] == "glide"


def test_api_key_nowhere_on_disk(ctx):
    route(meta(), ctx, Fake())
    route(meta(), ctx, Fake(errors=[ra.GlideError("http_500")]))
    files = [p for p in ctx.cache_path.parent.rglob("*") if p.is_file()]
    assert ctx.cache_path in files and ctx.log_path in files
    assert all(KEY not in p.read_text() for p in files)


@pytest.mark.parametrize("arg", ['[1]', '"s"', '5', 'null'])
def test_meta_wrong_type_exit2(arg, capsys):
    assert ra.main(["--meta", arg]) == 2
    assert capsys.readouterr().err.startswith("error:")


def test_meta_file_and_batch_wrong_type_exit2(tmp_path, capsys):
    f = tmp_path / "m.json"
    for body, argv in [('[1]', ["--meta-file"]), ('{"summary":"x"}', ["--batch"]), ('"s"', ["--batch"]),
                       ('[1,"x",null]', ["--batch"]), ('[[]]', ["--batch"]), ('{bad', ["--batch"])]:
        f.write_text(body)
        assert ra.main([*argv, str(f)]) == 2
        assert capsys.readouterr().err.startswith("error:")


def test_response_body_cap(monkeypatch):
    class Big:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, n=-1): return b" " * (n if n > 0 else 10**6)
    monkeypatch.setattr(ra, "urlopen", lambda r, timeout: Big())
    with pytest.raises(ra.GlideError) as ei:
        ra.call_glide({}, KEY, 1)
    assert ei.value.code == "invalid_response"


def test_redirect_refused(monkeypatch):
    h = ra._NoRedirect()
    req = ra.Request(ra.API_URL, headers={"X-API-Key": KEY})
    with pytest.raises(urllib.error.HTTPError) as ei:
        h.redirect_request(req, None, 302, "Found", Message(), "http://evil.example/")
    assert ei.value.code == 302

    def boom(r, timeout):
        raise urllib.error.HTTPError(ra.API_URL, 307, "m", Message(), None)
    monkeypatch.setattr(ra, "urlopen", boom)
    with pytest.raises(ra.GlideError) as ei2:
        ra.call_glide({}, KEY, 1)
    assert ei2.value.code == "redirect"


def test_redirect_falls_back(ctx):
    r = route(meta(), ctx, Fake(errors=[ra.GlideError("redirect")]))
    assert "fallback:redirect" in r["warn"]


def test_usage_ints_capped_and_no_token_usage(ctx):
    def t(p, k, to):
        resp = Fake()(p, k, to)
        resp["usage"] = {"input_tokens": 10**15, "output_tokens": float("nan")}
        resp["token_usage"] = 5
        return resp
    route(meta(), ctx, t)
    row = json.loads(ctx.log_path.read_text().splitlines()[0])
    assert row["input_tokens"] == 10**9 and row["output_tokens"] is None and "token_usage" not in row


def test_log_rotation_leaves_no_tmp(ctx):
    ctx.log_path.parent.mkdir(parents=True)
    ctx.log_path.write_text("".join(json.dumps({"p": "x" * 100}) + "\n" for _ in range(11000)))
    ra.log_line(ctx, {"i": 1})
    assert [p.name for p in ctx.log_path.parent.iterdir()] == [ctx.log_path.name]


# ---- correction cycle 2: regression tests for Fixes 1-4
# CPython 3.14 json overflows only around depth ~10000, so 100000 is a real RecursionError.
# 200 KB is over MAX_INPUT_BYTES, so user input hits the size cap first (also a clean exit 2).
DEEP_ARR = "[" * 100000 + "]" * 100000
# 60 KB: under the user-input cap; parses on 3.14 with depth 30000 and is rejected by the meta check.
DEEP_UNDER_CAP = '{"summary":' + "[" * 30000 + "]" * 30000 + "}"
OVERSIZE = '{"summary":"' + "x" * 70000 + '"}'
OVERRIDE_LINE = ("WARNING: explicit --model haiku overrides routing guard "
                 "(risk=high / below floor for nutrition_logic); independent QA is still required.")


def _cli(monkeypatch, tmp_path, capsys, argv):
    """Run the CLI with cache/log in tmp_path and the network function forbidden."""
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(ra, "call_glide", lambda *a: pytest.fail("network"))
    code = ra.main(argv)
    return code, capsys.readouterr()


# Fix 1: non-finite / negative metrics are rejected before anything is written
BAD_METRICS = [("duration_s", float("nan")), ("duration_s", float("inf")), ("duration_s", float("-inf")),
               ("duration_s", -1.0), ("claude_tokens", -1), ("cycles", -1),
               ("claude_tokens", 1.5), ("cycles", 2.0), ("claude_tokens", True)]


@pytest.mark.parametrize("field,value", BAD_METRICS)
def test_record_outcome_function_rejects_and_writes_nothing(ctx, field, value):
    kw = {"cycles": None, "claude_tokens": None, "duration_s": None, field: value}
    with pytest.raises(ValueError):
        ra.record_outcome(ctx, "abc123", "PASS", **kw)
    assert not ctx.log_path.exists()


@pytest.mark.parametrize("v", ["nan", "inf", "-inf", "-1"])
def test_record_outcome_cli_duration_rejected(monkeypatch, tmp_path, capsys, v):
    code, out = _cli(monkeypatch, tmp_path, capsys, ["--record-outcome", "abc123", "--qa", "PASS",
                                                     f"--duration-s={v}"])
    assert code == 2 and out.err.startswith("error:") and "Traceback" not in out.err + out.out
    assert not (tmp_path / "routing_log.jsonl").exists()


@pytest.mark.parametrize("argv", [["--cycles=-1"], ["--claude-tokens=-5"]])
def test_record_outcome_cli_counts_rejected(monkeypatch, tmp_path, capsys, argv):
    code, out = _cli(monkeypatch, tmp_path, capsys, ["--record-outcome", "abc123", "--qa", "PASS", *argv])
    assert code == 2 and out.err.startswith("error:") and "Traceback" not in out.err + out.out
    assert not (tmp_path / "routing_log.jsonl").exists()


def test_record_outcome_valid_values_still_work(ctx):
    row = ra.record_outcome(ctx, "abc123", "BLOCKED", cycles=0, claude_tokens=0, duration_s=0)
    assert row["duration_s"] == 0.0 and row["cycles"] == 0 and row["claude_tokens"] == 0
    assert json.loads(ctx.log_path.read_text().splitlines()[0])["qa"] == "BLOCKED"


def test_log_writer_never_emits_nan_tokens(ctx):
    ra.log_line(ctx, {"x": float("nan")})
    assert not ctx.log_path.exists()
    ra.log_line(ctx, {"x": 1})
    ra.log_line(ctx, {"x": float("inf")})
    text = ctx.log_path.read_text()
    assert text.count("\n") == 1 and "NaN" not in text and "Infinity" not in text


# Fix 2: deep nesting, malformed and oversize user input, deep cache and provider JSON
@pytest.mark.parametrize("body", [DEEP_ARR, DEEP_UNDER_CAP])
def test_deep_nesting_cli_clean_error_all_inputs(monkeypatch, tmp_path, capsys, body):
    f = tmp_path / "in.json"
    f.write_text(body)
    for argv in (["--meta", body], ["--meta-file", str(f)], ["--batch", str(f)]):  # no positional task
        code, out = _cli(monkeypatch, tmp_path, capsys, argv)
        assert code == 2, argv
        assert out.err.startswith("error:") and out.err.count("\n") == 1, argv
        assert "Traceback" not in out.err + out.out and out.out == "", argv


def test_forced_recursion_error_in_json_gives_exact_message(monkeypatch, tmp_path, capsys):
    """Exercises the RecursionError handler on every user-input path, whatever the interpreter's limit."""
    def boom(*a, **k):
        raise RecursionError("maximum recursion depth exceeded")
    monkeypatch.setattr(ra.json, "loads", boom)
    f = tmp_path / "in.json"
    f.write_text('{"summary":"x"}')
    for argv in (["x", "--meta", '{"summary":"x"}'], ["x", "--meta-file", str(f)], ["--batch", str(f)]):
        code, out = _cli(monkeypatch, tmp_path, capsys, argv)
        assert code == 2 and out.err.strip() == f"error: {ra.MALFORMED}", argv
        assert "Traceback" not in out.err + out.out, argv


@pytest.mark.parametrize("body", [OVERSIZE, "{bad", "x" * 65537])
def test_oversize_and_malformed_cli_clean_error(monkeypatch, tmp_path, capsys, body):
    f = tmp_path / "in.json"
    f.write_text(body)
    for argv in (["x", "--meta", body], ["x", "--meta-file", str(f)], ["--batch", str(f)]):
        code, out = _cli(monkeypatch, tmp_path, capsys, argv)
        assert code == 2 and out.err.startswith("error:") and "Traceback" not in out.err + out.out, argv


def test_oversize_message_is_specific(monkeypatch, tmp_path, capsys):
    code, out = _cli(monkeypatch, tmp_path, capsys, ["x", "--meta", OVERSIZE])
    assert code == 2 and out.err.strip() == "error: input too large"


def test_top_level_recursion_becomes_clean_error(monkeypatch, capsys):
    def boom(argv):
        raise RecursionError("deep")
    monkeypatch.setattr(ra, "_main", boom)
    assert ra.main(["x"]) == 2
    out = capsys.readouterr()
    assert out.err.strip() == f"error: {ra.MALFORMED}" and "Traceback" not in out.err + out.out


def test_deep_cache_file_is_corrupt_not_crash(ctx):
    ctx.cache_path.parent.mkdir(parents=True)
    ctx.cache_path.write_text(DEEP_ARR)
    f = Fake()
    r = route(meta(), ctx, f)
    assert "cache_corrupt" in r["warn"] and r["source"] == "glide" and len(f.calls) == 1


def test_deep_log_line_does_not_break_stats(ctx):
    ctx.log_path.parent.mkdir(parents=True)
    ctx.log_path.write_text(DEEP_ARR + "\n" + json.dumps({"kind": "outcome", "qa": "PASS"}) + "\n")
    s = ra.stats(ctx)
    assert s["qa"]["PASS"] == 1


@pytest.mark.parametrize("body", [b'{"answers":' + b"[" * 30000 + b"]" * 30000 + b"}",  # under MAX_BODY
                                  DEEP_ARR.encode()])  # over MAX_BODY
def test_deep_provider_response_is_invalid_response(ctx, monkeypatch, body):
    calls = []

    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, *a): return body

    def fake_urlopen(req, timeout):
        calls.append(req)
        return Resp()

    monkeypatch.setattr(ra, "urlopen", fake_urlopen)
    r = ra.route_many([meta()], ctx)[0]  # real call_glide path, transport left at default
    assert r["source"] == "fallback" and "fallback:invalid_response" in r["warn"]
    assert len(calls) == 1  # invalid_response is not retried


def test_forced_recursion_in_provider_json_is_invalid_response(ctx, monkeypatch):
    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, *a): return b'{"answers":{}}'

    calls = []
    monkeypatch.setattr(ra, "urlopen", lambda req, timeout: calls.append(req) or Resp())
    def boom(*a, **k):
        raise RecursionError("deep")
    monkeypatch.setattr(ra.json, "loads", boom)
    r = ra.route_many([meta()], ctx)[0]
    assert r["source"] == "fallback" and "fallback:invalid_response" in r["warn"] and len(calls) == 1


# Fix 3: an explicit fixed parallel is downgraded by the guard rule, and the effective
# strategy, the warn and execution_requested are all visible.
# Guard rule (apply_guards): role=qa -> single_agent; contracts != "frozen" -> sequential;
# dependencies != "none" -> sequential; batch conflict -> sequential.
PARALLEL_CASES = [
    ({"contracts": "unsettled"}, ["--contracts", "unsettled"], "contracts_unsettled", "sequential"),
    ({"contracts": "not_applicable"}, ["--contracts", "not_applicable"], "contracts_unsettled", "sequential"),
    ({"contracts": "frozen", "dependencies": "upstream"}, ["--contracts", "frozen", "--dependencies", "upstream"],
     "dependencies", "sequential"),
    ({"contracts": "frozen", "dependencies": "file_overlap"},
     ["--contracts", "frozen", "--dependencies", "file_overlap"], "dependencies", "sequential"),
    ({"contracts": "frozen", "role": "qa"}, ["--contracts", "frozen", "--role", "qa"], "qa", "single_agent"),
]


@pytest.mark.parametrize("kw,flags,why,effective", PARALLEL_CASES)
def test_explicit_parallel_downgraded_via_function_api(ctx, kw, flags, why, effective):
    f = Fake()
    r = route(meta(components=["web", "worker-api"], execution="parallel", **kw), ctx, f)
    assert r["execution"] == effective and f"parallel_downgraded:{why}" in r["warn"]
    assert r["execution_requested"] == "parallel"
    assert "execution" not in f.calls[0][0]["questions"]  # the fixed question is never sent


@pytest.mark.parametrize("kw,flags,why,effective", PARALLEL_CASES)
def test_explicit_parallel_downgraded_via_cli_flag(monkeypatch, tmp_path, capsys, kw, flags, why, effective):
    code, out = _cli(monkeypatch, tmp_path, capsys, ["x", "--type", "worker_feature", "--components", "web,worker-api",
                                                     "--execution", "parallel", *flags])
    r = json.loads(out.out)
    assert code == 0 and r["execution"] == effective and f"parallel_downgraded:{why}" in r["warn"]
    assert r["execution_requested"] == "parallel"


@pytest.mark.parametrize("kw,flags,why,effective", PARALLEL_CASES)
def test_explicit_parallel_downgraded_via_meta_json(monkeypatch, tmp_path, capsys, kw, flags, why, effective):
    m = {"summary": "x", "type": "worker_feature", "components": ["web", "worker-api"],
         "execution": "parallel", **kw}
    code, out = _cli(monkeypatch, tmp_path, capsys, ["--meta", json.dumps(m)])
    r = json.loads(out.out)
    assert code == 0 and r["execution"] == effective and f"parallel_downgraded:{why}" in r["warn"]
    assert r["execution_requested"] == "parallel"


def test_explicit_parallel_batch_overlap_downgraded(ctx):
    a = meta(contracts="frozen", components=["web", "worker-api"], execution="parallel", summary="a")
    b = meta(contracts="frozen", components=["worker-api", "d1"], execution="parallel", summary="b")
    f = Fake()
    ctx.transport = f
    out = ra.route_many([a, b], ctx)
    for r in out:
        assert r["execution"] == "sequential" and "parallel_downgraded:batch_overlap" in r["warn"]
        assert r["execution_requested"] == "parallel"
    assert out[0]["conflicts_with"] == [1]


def test_explicit_parallel_fixed_question_not_sent(ctx):
    f = Fake()
    r = route(meta(specialist="platform-developer", model="sonnet", execution="parallel", contracts="unsettled"),
              ctx, f)
    assert list(f.calls[0][0]["questions"]) == ["escalation"]
    assert r["execution"] == "sequential" and "parallel_downgraded:contracts_unsettled" in r["warn"]


def test_explicit_parallel_positive_control_kept(ctx, monkeypatch, tmp_path, capsys):
    r = route(meta(contracts="frozen", components=["web", "worker-api"], execution="parallel"), ctx, Fake())
    assert r["execution"] == "parallel" and not [w for w in r["warn"] if w.startswith("parallel_downgraded")]
    assert "execution_requested" not in r
    code, out = _cli(monkeypatch, tmp_path, capsys, ["x", "--type", "worker_feature", "--components", "web,worker-api",
                                                     "--contracts", "frozen", "--execution", "parallel"])
    cli_r = json.loads(out.out)
    assert code == 0 and cli_r["execution"] == "parallel" and "execution_requested" not in cli_r


# Fix 4: explicit --model haiku is honoured but recorded; GLiDE recommendations are never trusted
def test_explicit_haiku_high_risk_recorded(ctx):
    r = route(meta(type="nutrition_logic", risk="high", model="haiku", components=["nutrition-domain"],
                   summary="TOPSECRETOVERRIDE"), ctx, Fake())
    assert r["model"] == "haiku" and "fixed_haiku_with_risk_high" in r["warn"]
    assert r["overrides"] == ["model"] and r["risk"] == "high" and r["qa_required"] is True
    log = ctx.log_path.read_text()
    row = json.loads(log.splitlines()[0])
    assert row["overrides"] == ["model"] and row["risk"] == "high" and "TOPSECRETOVERRIDE" not in log


def test_explicit_haiku_floor_only_recorded(ctx):
    r = route(meta(type="queue_consumer", model="haiku"), ctx, Fake())
    assert r["model"] == "haiku" and r["overrides"] == ["model"] and r["qa_required"] is True
    assert r["risk"] == "medium"  # risk is included whenever an override is present


def test_explicit_haiku_low_risk_non_floor_has_no_flags(ctx, monkeypatch, tmp_path, capsys):
    r = route(meta(type="ui_component", components=["web"], model="haiku"), ctx, Fake())
    assert r["model"] == "haiku" and r["qa_required"] is True
    assert not {"overrides", "risk", "execution_requested"} & set(r)
    assert json.loads(ctx.log_path.read_text().splitlines()[0])["overrides"] == []
    code, out = _cli(monkeypatch, tmp_path, capsys, ["x", "--model", "haiku", "--type", "ui_component"])
    assert code == 0 and out.err == "" and "overrides" not in json.loads(out.out)


def test_cli_override_warning_on_stderr_only(monkeypatch, tmp_path, capsys):
    code, out = _cli(monkeypatch, tmp_path, capsys, ["x", "--model", "haiku", "--risk", "high",
                                                     "--type", "nutrition_logic"])
    assert code == 0 and out.err == OVERRIDE_LINE + "\n"
    r = json.loads(out.out)  # stdout stays pure JSON
    assert r["overrides"] == ["model"] and r["risk"] == "high" and r["qa_required"] is True
    code, out = _cli(monkeypatch, tmp_path, capsys, ["x", "--model", "haiku", "--type", "queue_consumer"])
    assert out.err == "WARNING: explicit --model haiku overrides routing guard (below floor for queue_consumer); " \
                      "independent QA is still required.\n"


def test_stats_counts_overrides(ctx, monkeypatch, tmp_path):
    monkeypatch.setattr(ra, "CACHE_DIR", ctx.log_path.parent)
    route(meta(type="queue_consumer", model="haiku"), ctx, Fake())
    route(meta(type="ui_component", components=["web"], model="haiku"), ctx, Fake())
    assert ra.stats(ctx)["overridden"] == 1


GLIDE_AGGRESSIVE = {"model": "haiku", "execution": "parallel", "escalation": "upgrade_model",
                    "specialist": "frontend-developer"}


@pytest.mark.parametrize("comps", [["web", "worker-api"], ["web"], []])  # >=2 owners, one owner, none
@pytest.mark.parametrize("risk", ["low", "normal", "high"])
@pytest.mark.parametrize("t", list(ra.TYPES))
@pytest.mark.parametrize("contracts", list(ra.ENUMS["contracts"]))
@pytest.mark.parametrize("deps", list(ra.ENUMS["dependencies"]))
def test_glide_aggressive_answers_never_break_hard_constraints(ctx, comps, risk, t, contracts, deps):
    """Not fixed: whatever GLiDE recommends, the guards decide and nothing is an override."""
    r = route(meta(type=t, risk=risk, contracts=contracts, dependencies=deps, components=comps),
              ctx, Fake(GLIDE_AGGRESSIVE))
    assert r["source"] == "glide"
    if risk == "high" or t in ra.FLOOR_TYPES:
        assert r["model"] != "haiku"  # hard: no haiku at high risk or on a floor type
    if r["execution"] == "parallel":  # hard: parallel only if frozen + no deps + >=2 owners, not qa
        assert contracts == "frozen" and deps == "none" and len(comps) >= 2
    assert "overrides" not in r and r["qa_required"] is True  # no override without a fixed model
    assert ("risk" in r) == (risk == "high")


def test_glide_parallel_never_for_qa_role(ctx):
    r = route(meta(role="qa", contracts="frozen", dependencies="none", components=["web", "worker-api"]),
              ctx, Fake(GLIDE_AGGRESSIVE))
    assert r["execution"] != "parallel" and r["specialist"] == "qa"


# Correction cycle 2 (QA): parallel needs >= 2 owners. One owner -> single_agent, no owner -> sequential.
@pytest.mark.parametrize("comps", [["web"], []])
def test_explicit_parallel_single_or_no_owner_function_api(ctx, comps):
    r = route(meta(contracts="frozen", components=comps, execution="parallel"), ctx, Fake())
    want, why = ("single_agent", "single_owner") if comps else ("sequential", "no_components")
    assert r["execution"] == want and f"parallel_downgraded:{why}" in r["warn"]
    assert r["execution_requested"] == "parallel"


@pytest.mark.parametrize("flags", [["--components", "web"], []], ids=["one_owner", "no_components"])
def test_explicit_parallel_single_or_no_owner_cli(monkeypatch, tmp_path, capsys, flags):
    code, out = _cli(monkeypatch, tmp_path, capsys, ["x", "--type", "worker_feature", "--contracts", "frozen",
                                                     "--execution", "parallel", *flags])
    r = json.loads(out.out)
    want, why = ("single_agent", "single_owner") if flags else ("sequential", "no_components")
    assert code == 0 and r["execution"] == want and f"parallel_downgraded:{why}" in r["warn"]
    assert r["execution_requested"] == "parallel" and r["qa_required"] is True


@pytest.mark.parametrize("comps", [["web"], []])
def test_glide_recommended_parallel_single_or_no_owner(ctx, comps):
    r = route(meta(contracts="frozen", dependencies="none", components=comps), ctx, Fake({"execution": "parallel"}))
    assert r["execution"] != "parallel" and r["source"] == "glide"
    assert "parallel_downgraded:" + ("single_owner" if comps else "no_components") in r["warn"]


def test_single_owner_batch_no_parallel(ctx):
    a = meta(contracts="frozen", components=["web"], execution="parallel", summary="a")
    b = meta(contracts="frozen", components=["d1"], execution="parallel", summary="b")
    c = meta(contracts="frozen", components=[], execution="parallel", summary="c")
    out = ra.route_many([a, b, c], ctx)
    assert [r["execution"] for r in out] == ["single_agent", "single_agent", "sequential"]
    assert "parallel_downgraded:single_owner" in out[0]["warn"]
    assert "parallel_downgraded:no_components" in out[2]["warn"]
    assert all(r["qa_required"] is True and r["execution_requested"] == "parallel" for r in out)


def test_two_owner_positive_control_still_parallel(ctx):
    r = route(meta(contracts="frozen", dependencies="none", components=["web", "worker-api"]), ctx,
              Fake({"execution": "parallel"}))
    assert r["execution"] == "parallel" and "execution_requested" not in r and r["qa_required"] is True


def test_qa_required_always_present(ctx):
    assert route(meta(type="ui_component", components=["web"]), ctx, Fake())["qa_required"] is True


# ---------------------------------------------------------------- QA risk tiers and minimum model
def qa(**kw):
    return meta(role="qa", type="ui_component", components=["web"], **kw)


QA_TABLE = [("low", "haiku", "haiku"), ("low", "sonnet", "sonnet"), ("medium", "haiku", "sonnet"),
            ("medium", "opus", "opus"), ("high", "haiku", "sonnet"), ("high", "sonnet", "sonnet"),
            ("high", "opus", "opus"), ("critical", "haiku", "opus"), ("critical", "sonnet", "opus"),
            ("critical", "opus", "opus")]


@pytest.mark.parametrize("risk,rec,eff", QA_TABLE)
def test_qa_minimum_model_table(ctx, risk, rec, eff):
    r = route(qa(risk=risk), ctx, Fake({"model": rec}))
    assert r["model"] == eff and r["qa_risk"] == risk and r["model"] in ra.TIERS
    if rec != eff:
        assert r["recommended_model"] == rec and f"qa_model_upgraded:{risk}" in r["warn"]
    else:
        assert "recommended_model" not in r and f"qa_model_upgraded:{risk}" not in r["warn"]
    assert not any(w.startswith("qa_risk_raised") for w in r["warn"])


def test_qa_cache_hit_and_tampered_entry_still_enforced(ctx):
    f = Fake({"model": "haiku"})
    r1 = route(qa(risk="medium"), ctx, f)
    r2 = route(qa(risk="medium"), ctx, f)
    assert len(f.calls) == 1 and r2["source"] == "cache"
    assert r1["model"] == r2["model"] == "sonnet" and r2["recommended_model"] == "haiku"
    m = qa(risk="critical")
    ra.save_cache(ctx.cache_path, {ra.plan_for(m)["key"]: {"t": ctx.clock[0], "a": {
        "model": ["haiku", 0.9], "execution": ["single_agent", 0.9], "escalation": ["retry_same_model", 0.9]}}})
    f = Fake()
    r = route(m, ctx, f)
    assert not f.calls and r["source"] == "cache" and r["model"] == "opus" and r["recommended_model"] == "haiku"


@pytest.mark.parametrize("risk", ["low", "medium", "high", "critical"])
@pytest.mark.parametrize("t,comps", [("ui_component", ["web"]), ("architecture", [])])
def test_qa_offline_fallback_meets_minimum(ctx, risk, t, comps):
    ctx.api_key = None
    r = ra.route_many([meta(role="qa", type=t, components=comps, risk=risk)], ctx)[0]
    eff = r["qa_risk"]
    assert r["source"] == "fallback" and ra.TIERS.index(r["model"]) >= ra.TIERS.index(ra.QA_MIN_MODEL[eff])


def test_qa_manual_model_below_minimum(monkeypatch, tmp_path, capsys):
    monkeypatch.delenv("FASTINO_API_KEY", raising=False)
    base = ["x", "--role", "qa", "--type", "ui_component", "--components", "web", "--risk", "medium"]
    code, out = _cli(monkeypatch, tmp_path, capsys, [*base, "--model", "haiku"])
    r = json.loads(out.out)
    assert code == 0 and r["model"] == "sonnet" and r["model_requested"] == "haiku" and r["overrides"] == ["model"]
    assert "qa_model_override_denied:medium" in r["warn"] and "recommended_model" not in r
    assert out.err.startswith("WARNING:") and "--authorize-qa-below-min" in out.err and "sonnet" in out.err
    code, out = _cli(monkeypatch, tmp_path, capsys, [*base, "--model", "haiku", "--authorize-qa-below-min"])
    r = json.loads(out.out)
    assert code == 0 and r["model"] == "haiku" and "qa_downgrade_authorized" in r["warn"]
    assert r["overrides"] == ["model"] and out.err.startswith("WARNING:") and "model_requested" not in r
    code, out = _cli(monkeypatch, tmp_path, capsys, [*base, "--risk", "critical", "--model", "sonnet",
                                                     "--authorize-qa-below-min"])
    assert code == 2 and out.out == "" and out.err.startswith("error:")
    code, out = _cli(monkeypatch, tmp_path, capsys, [*base, "--hazard", "credentials", "--model", "haiku",
                                                     "--authorize-qa-below-min"])
    assert code == 2  # hazards make the effective risk critical
    code, out = _cli(monkeypatch, tmp_path, capsys, [*base, "--model", "opus"])
    r = json.loads(out.out)
    assert code == 0 and r["model"] == "opus" and out.err == "" and "overrides" not in r


def test_developer_routing_unchanged_and_normal_alias(ctx):
    dev = dict(type="ui_component", components=["web"])
    assert route(meta(**dev, risk="medium"), ctx, Fake({"model": "haiku"}))["model"] == "haiku"
    for risk in ("high", "critical"):
        r = route(meta(**dev, risk=risk), ctx, Fake({"model": "haiku"}))
        assert r["model"] == "sonnet" and "risk_high_haiku_elevated" in r["warn"]
        assert not {"qa_risk", "recommended_model"} & set(r)
    r = route(meta(**dev, hazards=["credentials"]), ctx, Fake({"model": "haiku"}))
    assert r["model"] == "sonnet" and "qa_risk" not in r
    assert meta(risk="normal")["risk"] == "medium"
    assert ra.plan_for(meta(risk="normal"))["key"] == ra.plan_for(meta(risk="medium"))["key"]
    assert ra.plan_for(meta(risk="medium"))["key"] != ra.plan_for(meta(risk="medium", hazards=["credentials"]))["key"]
    with pytest.raises(ra.MetaError):
        meta(risk="catastrophic")


def test_qa_model_single_field_and_claude_md_contract(ctx):
    for risk in ("low", "critical"):
        r = route(qa(risk=risk), ctx, Fake({"model": "haiku"}))
        assert r["model"] in {"haiku", "sonnet", "opus"} and "effective_model" not in r
    assert "model=<model>" in (REPO_ROOT / "CLAUDE.md").read_text(encoding="utf-8")


@pytest.mark.parametrize("kw,risk,src,model", [
    (dict(type="nutrition_logic", components=["web"], risk="low"), "high", "type", "sonnet"),
    (dict(type="worker_feature", components=["web"], risk="low"), "medium", "type", "sonnet"),
    (dict(components=["d1"], risk="low"), "high", "components", "sonnet"),
    (dict(hazards=["credentials"], risk="low"), "critical", "hazard", "opus"),
])
def test_qa_risk_floors_cannot_be_lowered(ctx, kw, risk, src, model):
    r = route(meta(role="qa", **{"type": "ui_component", "components": ["web"], **kw}), ctx, Fake({"model": "haiku"}))
    assert r["qa_risk"] == risk and f"qa_risk_raised:{src}" in r["warn"] and r["model"] == model


def test_qa_consider_opus_advisory_and_hazard_validation(ctx):
    r = route(qa(risk="high", complexity="high"), ctx, Fake({"model": "sonnet"}))
    assert "qa_consider_opus" in r["warn"] and r["model"] == "sonnet"
    r = route(qa(risk="high", failure=fail("qa_fail", 2)), ctx, Fake({"model": "sonnet"}))
    assert "qa_consider_opus" in r["warn"]
    assert "qa_consider_opus" not in route(qa(risk="high"), ctx, Fake({"model": "sonnet"}))["warn"]
    for bad in (["bitcoin"], list(ra.HAZARDS) + ["credentials"], "credentials"):
        with pytest.raises(ra.MetaError):
            qa(hazards=bad)
    assert qa(hazards=list(ra.HAZARDS))["hazards"] == sorted(ra.HAZARDS)


def test_qa_log_row_has_risk_and_recommended_no_text(ctx):
    route(qa(risk="medium", summary="TOPSECRETTASK"), ctx, Fake({"model": "haiku"}))
    log = ctx.log_path.read_text()
    row = json.loads(log.splitlines()[0])
    assert row["qa_risk"] == "medium" and row["recommended_model"] == "haiku" and "TOPSECRETTASK" not in log
    assert ra.stats(ctx)["qa_upgrades"] == 1


# ---------------------------------------------------------------- re-verification of reviewed files
@pytest.fixture
def repo(ctx, tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    (root / "a.md").write_text("a1")
    (root / "b.md").write_text("b1")
    ctx.root = root
    return root


def test_reviewed_fresh_stale_deleted_unreviewed(ctx, repo):
    assert ra.check_reviewed(ctx, "abc123") == {"status": "unreviewed", "changed": []}
    ra.record_outcome(ctx, "abc123", "PASS", reviewed=["a.md", "b.md"])
    assert ra.check_reviewed(ctx, "abc123") == {"status": "fresh", "changed": []}
    (repo / "b.md").write_text("b2")
    assert ra.check_reviewed(ctx, "abc123") == {"status": "stale", "changed": ["b.md"]}
    ra.record_outcome(ctx, "abc123", "PASS", reviewed=["a.md", "b.md"])  # re-review final bytes
    assert ra.check_reviewed(ctx, "abc123")["status"] == "fresh"
    (repo / "a.md").unlink()
    assert ra.check_reviewed(ctx, "abc123") == {"status": "stale", "changed": ["a.md"]}


def test_reviewed_fail_outcome_ignored_and_exit_codes(ctx, repo, monkeypatch, capsys):
    orig = ra.Ctx
    monkeypatch.setattr(ra, "Ctx", lambda **kw: orig(**{**kw, "root": repo, "log_path": ctx.log_path}))
    monkeypatch.setattr(ra, "CACHE_DIR", ctx.log_path.parent)
    ra.record_outcome(ctx, "abc123", "FAIL", reviewed=["a.md"])
    assert ra.main(["--check-reviewed", "abc123"]) == 3
    assert json.loads(capsys.readouterr().out)["status"] == "unreviewed"
    assert ra.main(["--record-outcome", "abc123", "--qa", "PASS", "--reviewed", "a.md,b.md"]) == 0
    assert ra.main(["--check-reviewed", "abc123"]) == 0
    assert json.loads(capsys.readouterr().out) == {"status": "fresh", "changed": []}
    (repo / "b.md").write_text("changed")
    assert ra.main(["--check-reviewed", "abc123"]) == 3
    assert json.loads(capsys.readouterr().out) == {"status": "stale", "changed": ["b.md"]}


def test_reviewed_path_rejections_write_nothing(ctx, repo, tmp_path, monkeypatch, capsys):
    (tmp_path / "outside.md").write_text("x")
    (repo / "link.md").symlink_to(tmp_path / "outside.md")
    (repo / "sub").mkdir()
    bad = ["/etc/passwd", str(tmp_path / "outside.md"), "../outside.md", "sub/../../outside.md", "link.md",
           "sub", "missing.md", ""]
    for p in bad:
        with pytest.raises(ValueError):
            ra.record_outcome(ctx, "abc123", "PASS", reviewed=["a.md", p])
    with pytest.raises(ValueError):
        ra.record_outcome(ctx, "abc123", "PASS", reviewed=[f"f{i}" for i in range(51)])
    assert not ctx.log_path.exists()
    orig = ra.Ctx
    monkeypatch.setattr(ra, "Ctx", lambda **kw: orig(**{**kw, "root": repo}))
    monkeypatch.setattr(ra, "CACHE_DIR", ctx.log_path.parent)
    assert ra.main(["--record-outcome", "abc123", "--qa", "PASS", "--reviewed", "../outside.md"]) == 2
    assert capsys.readouterr().err.startswith("error:") and not ctx.log_path.exists()


# ---- --status (nonsecret live-routing readiness)
def test_status_key_absent_reports_fallback(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    monkeypatch.delenv("FASTINO_API_KEY", raising=False)
    monkeypatch.setattr(ra, "call_glide", lambda *a: pytest.fail("status must not call the network"))
    assert ra.main(["--status"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["key"] == "NOT set" and out["live_calls_possible"] is False
    assert "fallback:no_key" in out["next_uncached_routing"] and out["endpoint_host"] == "api.fastino.ai"
    assert out["cache_entries"] == 0 and out["hint"]


def test_status_key_present_never_leaks(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    monkeypatch.setenv("FASTINO_API_KEY", KEY)
    monkeypatch.setattr(ra, "call_glide", lambda *a: pytest.fail("status must not call the network"))
    assert ra.main(["--status"]) == 0
    raw = capsys.readouterr()
    out = json.loads(raw.out)
    assert out["key"] == "set" and out["live_calls_possible"] is True and out["next_uncached_routing"] == "live"
    assert KEY not in raw.out + raw.err and str(len(KEY)) not in json.dumps({k: v for k, v in out.items() if k not in ("cache_entries", "no_key_fallbacks_logged", "cache_corrupt", "last_20_routing_sources")})
    assert not (tmp_path / "routing_log.jsonl").exists()  # status writes nothing


def test_status_counts_sources_and_no_key_fallbacks(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    monkeypatch.delenv("FASTINO_API_KEY", raising=False)
    assert ra.main(["Add spinner", "--type", "ui_component"]) == 0
    capsys.readouterr()
    assert ra.main(["--status"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["no_key_fallbacks_logged"] == 1 and out["last_20_routing_sources"]["fallback"] == 1


@pytest.mark.parametrize("warn", [5, True, "fallback:no_key", None, {}, [1, 2]])
def test_status_tolerates_malformed_log_rows_and_writes_nothing(monkeypatch, tmp_path, capsys, warn):
    monkeypatch.setattr(ra, "CACHE_DIR", tmp_path)
    monkeypatch.delenv("FASTINO_API_KEY", raising=False)
    (tmp_path / "routing_log.jsonl").write_text(json.dumps({"kind": "routing", "source": "fallback", "warn": warn}) + "\n")
    before = sorted(p.name for p in tmp_path.iterdir())
    assert ra.main(["--status"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["no_key_fallbacks_logged"] == 0 and sorted(p.name for p in tmp_path.iterdir()) == before
