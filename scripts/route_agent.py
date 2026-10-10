#!/usr/bin/env python3
"""ValueScope routing advisor using Fastino GLiDE (build-time dev utility).

RECOMMENDS specialist, Claude model, execution mode and escalation action; it
launches nothing. Stdlib only. One GLiDE request answers all undetermined
decisions over one shared compact state. Guards in this file (never GLiDE) have
the last word; a deterministic table is the fallback when GLiDE is unavailable.

Usage:
    export FASTINO_API_KEY=...   # env only; this tool never reads .env files
    (or: uv run --env-file .env python scripts/route_agent.py ...)
    python scripts/route_agent.py 'Add spinner to results' --type ui_component \\
        --components web --complexity low --testability deterministic
    python scripts/route_agent.py --meta '{"summary":"Fix budget race","type":"debugging",
        "risk":"high","failure":{"kind":"qa_fail","attempts":2,"model_used":"sonnet"}}'
    python scripts/route_agent.py --batch tasks.json      # list of <= 12 metas
    python scripts/route_agent.py 'x' --dry-run           # print payload, no network
    python scripts/route_agent.py --record-outcome KEY --qa PASS --cycles 1
    python scripts/route_agent.py --stats

Fastino facts used (docs.fastino.ai, read 2026-10-09): POST /v1/systemone, header
X-API-Key, body fields model/state/questions only, model "fastino/GLiDE".
UNVERIFIED: exact rate limits, free-plan quotas, latency, determinism of outputs.
The API has no multi-state batching, so --batch is cache dedupe + at most 3
concurrent workers. Confidence is the provider's margin between the two most
likely options, NOT a calibrated probability of success; it is passed through
(only if finite and within [0,1]) or null, never invented.

Warn codes: fallback:<code> (no_key, timeout, network, redirect, invalid_response,
http_<n>), cache_corrupt, low_margin:<q>, risk_high_haiku_elevated, model_floor:<type>,
fixed_haiku_with_risk_high / fixed_model_below_floor:<type> (an explicit --model haiku is
honoured but flagged, never silent), parallel_downgraded:<why>, no_higher_model,
model_bumped, escalation_normalized (GLiDE upgrade_model/blocked with no failure
evidence mapped to retry_same_model/request_clarification).
QA policy (role=qa only): effective qa_risk = max(risk, type floor, component floor, hazards->critical);
minimum model low=haiku, medium/high=sonnet, critical=opus; `model` is the effective model to use
(warn qa_risk_raised:<src>, qa_model_upgraded:<risk>, qa_model_override_denied:<risk>,
qa_downgrade_authorized, qa_consider_opus). Legacy risk "normal" == medium.
Re-verification: --record-outcome KEY --qa PASS --reviewed a,b stores file sha256; --check-reviewed KEY
prints fresh|stale|unreviewed (exit 0 only for fresh, 3 otherwise).
Result fields: qa_required=true always; overrides=["model"] + risk when an explicit --model
haiku overrides a guard (risk is also present whenever risk=high); execution_requested
="parallel" only when a parallel recommendation was downgraded.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import socket
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

API_URL = "https://api.fastino.ai/v1/systemone"
MODEL = "fastino/GLiDE"
ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / ".cache" / "glide"  # inside git-ignored .cache/
MAX_BODY = 65536
MAX_INPUT_BYTES = 65536  # user JSON (--meta, --meta-file, --batch)
MALFORMED = "input is malformed or too deeply nested"
TTL_S, MAX_ENTRIES, MAX_BATCH, WORKERS, MAX_RETRY_AFTER = 7 * 86400, 200, 12, 3, 5.0
LOG_MAX_BYTES, LOW_MARGIN, PRICE_PER_M = 1_000_000, 0.15, 0.15  # list price, input tokens

SPECIALISTS = {
    "platform-developer": "Workers, Queues, Cron, Wrangler, HTTP handlers, bindings, orchestration glue",
    "data-developer": "D1 schema, SQL, migrations, caches, budget ledger, data integrity",
    "product-developer": "Bright Data, Amazon adapters, pagination, ASIN, prices, GTIN",
    "nutrition-developer": "USDA, Open Food Facts, nutrition matching, units, ranking maths",
    "frontend-developer": "Preact, Vite, UI, components, accessibility, browser API client",
    "overseer": "Architecture, docs, contracts, decomposition, integration, unclear ownership",
}
MODELS = {
    "haiku": "Prefer for straightforward well-specified low-risk testable work: boilerplate, small UI, simple tests, config, repo inspection, docs, mechanical refactors",
    "sonnet": "Standard engineering: Worker handlers, D1 queries/migrations, queue consumers, API integrations, nontrivial debugging",
    "opus": "Architecture, concurrency, data integrity, ambiguous nutrition maths, security-critical reasoning, repeated failures, cross-component conflicts",
}
EXECUTIONS = {
    "single_agent": "One owner, no cross-domain edits",
    "parallel": "Only if contracts frozen, no unresolved dependencies, non-overlapping file ownership, independently testable",
    "sequential": "Dependencies, migrations before code, or shared contracts still to settle",
}
ESCALATIONS = {
    "retry_same_model": "Retry with the same model (preferred default on first routing)",
    "upgrade_model": "Failure evidence shows the model is too weak; use a stronger one",
    "request_clarification": "Requirements missing or ambiguous; ask before more work",
    "blocked": "Permission, credential, approval or resource blocker",
}
QUESTIONS = {
    "specialist": ("Which ONE specialist owns this task?", SPECIALISTS),
    "model": ("Cheapest Claude model likely to be QA-verified correct, counting expected rework?", MODELS),
    "execution": ("How should the work be executed?", EXECUTIONS),
    "escalation": ("Next action given state.failure; with no failure give the preferred fallback policy.", ESCALATIONS),
}
TIERS = ("haiku", "sonnet", "opus")
TYPES = ("ui_component", "repo_inspection", "doc_update", "config_change", "test_writing",
         "refactor_small", "worker_feature", "d1_schema_or_migration", "queue_consumer",
         "provider_integration", "nutrition_logic", "ranking_logic", "debugging",
         "architecture", "cross_component", "other")
OWNER = {"worker-api": "platform-developer", "queue": "platform-developer", "d1": "data-developer",
         "provider-amazon": "product-developer", "provider-nutrition": "nutrition-developer",
         "nutrition-domain": "nutrition-developer", "ranking": "nutrition-developer",
         "web": "frontend-developer", "docs": "overseer", "tooling": "overseer"}
ENUMS = {
    "complexity": ("low", "medium", "high"), "risk": ("low", "medium", "high", "critical"),
    "contracts": ("frozen", "unsettled", "not_applicable"),
    "dependencies": ("none", "upstream", "file_overlap"),
    "testability": ("deterministic", "partial", "manual"), "role": ("developer", "qa"),
}
DEFAULTS = {"complexity": "medium", "risk": "medium", "contracts": "not_applicable",
            "dependencies": "none", "testability": "partial", "role": "developer", "type": "other"}
LEGACY_RISK = {"normal": "medium"}  # accepted on input, normalised before state/cache key
HAZARDS = ("credentials", "paid_api_charges", "data_corruption", "security_vulnerability")
RISK_ORDER = ENUMS["risk"]
QA_MIN_MODEL = {"low": "haiku", "medium": "sonnet", "high": "sonnet", "critical": "opus"}
QA_TYPE_FLOOR = {"nutrition_logic": "high", "ranking_logic": "high", "d1_schema_or_migration": "high",
                 "queue_consumer": "high", "provider_integration": "high", "architecture": "high",
                 "cross_component": "high", "worker_feature": "medium", "debugging": "medium"}
QA_COMPONENT_FLOOR = {c: "high" for c in ("queue", "d1", "provider-amazon", "provider-nutrition",
                                          "nutrition-domain", "ranking")}
FAIL_KINDS = ("qa_fail", "test_fail", "env", "ambiguity", "permission_denied", "none")
BLOCKERS = ("permission", "credential", "approval", "resource")
FLOOR_TYPES = ("nutrition_logic", "ranking_logic", "d1_schema_or_migration", "queue_consumer",
               "architecture", "cross_component", "provider_integration")
# type -> (specialist, model); "?x" = derive from components, default x
FALLBACK = {
    "ui_component": ("frontend-developer", "haiku"), "repo_inspection": ("?overseer", "haiku"),
    "doc_update": ("overseer", "haiku"), "config_change": ("platform-developer", "haiku"),
    "test_writing": ("?platform-developer", "haiku"), "refactor_small": ("?platform-developer", "haiku"),
    "worker_feature": ("platform-developer", "sonnet"), "d1_schema_or_migration": ("data-developer", "sonnet"),
    "queue_consumer": ("platform-developer", "sonnet"), "provider_integration": ("product-developer", "sonnet"),
    "nutrition_logic": ("nutrition-developer", "sonnet"), "ranking_logic": ("nutrition-developer", "sonnet"),
    "debugging": ("?platform-developer", "sonnet"), "architecture": ("overseer", "opus"),
    "cross_component": ("overseer", "sonnet"), "other": ("overseer", "sonnet"),
}
POLICY_VERSION = hashlib.sha256(json.dumps(
    [QUESTIONS, TIERS, TYPES, OWNER, ENUMS, FLOOR_TYPES, FALLBACK, MODEL, LEGACY_RISK, HAZARDS,
     QA_MIN_MODEL, QA_TYPE_FLOOR, QA_COMPONENT_FLOOR],
    sort_keys=True).encode()).hexdigest()[:8]


class MetaError(ValueError):
    """Invalid task metadata; message names the field only, never its value."""


class GlideError(Exception):
    def __init__(self, code: str, retry_after: float | None = None):
        super().__init__(code)
        self.code, self.retry_after = code, retry_after


# ---------------------------------------------------------------- metadata
def _enum(name: str, value: Any, allowed: tuple) -> Any:
    if not isinstance(value, str) or value not in allowed:
        raise MetaError(f"invalid {name}")
    return value


def _text(name: str, value: Any, limit: int) -> str:
    if not isinstance(value, str):
        raise MetaError(f"invalid {name}")
    return " ".join(value.split())[:limit]


def normalize_meta(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise MetaError("meta must be an object")
    known = {"summary", "type", "components", "failure", "blockers", "context",
             "specialist", "model", "execution", "hazards", "authorize_qa_below_min", *ENUMS}
    if set(raw) - known:
        raise MetaError("unknown field")
    m: dict[str, Any] = {"summary": _text("summary", raw.get("summary", ""), 300)}
    if not m["summary"]:
        raise MetaError("summary required")
    m["context"] = _text("context", raw.get("context", ""), 600)
    m["type"] = _enum("type", raw.get("type", DEFAULTS["type"]), TYPES)
    for k, allowed in ENUMS.items():
        v = raw.get(k, DEFAULTS[k])
        if k == "risk" and isinstance(v, str):
            v = LEGACY_RISK.get(v, v)
        m[k] = _enum(k, v, allowed)
    hz = raw.get("hazards", [])
    if not isinstance(hz, list) or len(hz) > 4:
        raise MetaError("invalid hazards")
    m["hazards"] = sorted({_enum("hazards", i, HAZARDS) for i in hz})
    auth = raw.get("authorize_qa_below_min", False)
    if not isinstance(auth, bool):
        raise MetaError("invalid authorize_qa_below_min")
    m["authorize"] = auth
    for k, items, allowed in (("components", raw.get("components", []), tuple(OWNER)),
                              ("blockers", raw.get("blockers", []), BLOCKERS)):
        if not isinstance(items, list):
            raise MetaError(f"invalid {k}")
        m[k] = sorted({_enum(k, i, allowed) for i in items})
    fixed = {}
    for k, allowed in (("specialist", (*SPECIALISTS, "qa")), ("model", TIERS), ("execution", tuple(EXECUTIONS))):
        if raw.get(k) is not None:
            fixed[k] = _enum(k, raw[k], allowed)
    if m["role"] == "qa":
        fixed["specialist"] = "qa"
    m["fixed"] = fixed
    if auth and m["role"] != "qa":
        raise MetaError("authorize_qa_below_min requires role qa")
    if auth and qa_risk(m)[0] == "critical":
        raise MetaError("authorize_qa_below_min is not allowed for critical risk")
    f = raw.get("failure")
    m["failure"] = None
    if f is not None:
        if not isinstance(f, dict) or set(f) - {"kind", "attempts", "model_used", "summary"}:
            raise MetaError("invalid failure")
        att = f.get("attempts", 1)
        if isinstance(att, bool) or not isinstance(att, int) or not 0 <= att <= 99:
            raise MetaError("invalid failure attempts")
        m["failure"] = {"kind": _enum("failure kind", f.get("kind", "none"), FAIL_KINDS), "attempts": att,
                        "model_used": _enum("failure model_used", f.get("model_used", "sonnet"), TIERS),
                        "summary": _text("failure summary", f.get("summary", ""), 200)}
    return m


def _max_risk(*levels: str) -> str:
    return max(levels, key=RISK_ORDER.index)


def qa_risk(m: dict) -> tuple[str, list[str]]:
    """Effective QA risk and the sources (type|components|hazard) that raised it above declared."""
    declared = m["risk"]
    contrib = {"type": QA_TYPE_FLOOR.get(m["type"], "low"),
               "components": _max_risk("low", *(QA_COMPONENT_FLOOR.get(c, "low") for c in m["components"])),
               "hazard": "critical" if m["hazards"] else "low"}
    eff = _max_risk(declared, *contrib.values())
    return eff, [s for s, v in contrib.items() if RISK_ORDER.index(v) > RISK_ORDER.index(declared)]


def dev_risk_high(m: dict) -> bool:
    return m["risk"] in ("high", "critical") or bool(m["hazards"])


def forced_escalation(m: dict) -> str | None:
    kind = (m["failure"] or {}).get("kind")
    if m["blockers"] or kind == "permission_denied":
        return "blocked"
    return {"env": "retry_same_model", "ambiguity": "request_clarification"}.get(kind)


def make_state(m: dict, fixed: dict) -> dict:
    keys = ("summary", "type", "components", "complexity", "risk", "contracts", "dependencies",
            "testability", "role", "hazards", "failure", "blockers", "context")
    state = {k: m[k] for k in keys if m[k] not in ("", [], None)}
    if fixed:
        state["fixed"] = fixed
    return state


def plan_for(m: dict) -> dict:
    fixed = dict(m["fixed"])
    forced = forced_escalation(m)
    if forced:
        fixed["escalation"] = forced
    ask = [] if forced == "blocked" else [q for q in QUESTIONS if q not in fixed]
    payload = {"model": MODEL, "state": make_state(m, fixed), "questions": {
        q: {"type": "choice", "instructions": QUESTIONS[q][0], "criteria": QUESTIONS[q][1]} for q in ask}}
    f = m["failure"]
    sig = {"type": m["type"], "components": m["components"], "fixed": fixed, "policy": POLICY_VERSION,
           **{k: m[k] for k in ("complexity", "risk", "contracts", "dependencies", "testability", "role")},
           "hazards": m["hazards"], "failure": f and [f["kind"], f["attempts"], f["model_used"]],
           "avail": [sorted(MODELS), sorted(SPECIALISTS)]}
    key = hashlib.sha256(json.dumps(sig, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"key": key, "ask": ask, "fixed": fixed, "payload": payload}


# ---------------------------------------------------------------- fallback and guards
def owners(m: dict) -> list[str]:
    return sorted({OWNER[c] for c in m["components"]})


def fallback_decisions(m: dict) -> dict[str, str]:
    spec, model = FALLBACK[m["type"]]
    own = owners(m)
    if spec.startswith("?"):
        spec = own[0] if own else spec[1:]
    if m["type"] == "provider_integration" and "provider-nutrition" in m["components"]:
        spec = "nutrition-developer"
    if m["type"] == "nutrition_logic" and m["complexity"] == "high" and m["risk"] in ("high", "critical"):
        model = "opus"
    par = m["contracts"] == "frozen" and m["dependencies"] == "none" and len(own) > 1
    ex = "parallel" if par else ("single_agent" if len(own) <= 1 else "sequential")
    return {"specialist": spec, "model": model, "execution": ex, "escalation": "retry_same_model"}


def apply_guards(m: dict, d: dict, warn: list[str], conflict: bool = False,
                 overrides: list[str] | None = None) -> None:
    """Guards have the last word, including over explicit (fixed) values. An explicit
    haiku that breaks a guard is kept, but flagged in warn and recorded in overrides."""
    fixed, f = m["fixed"], m["failure"] or {}
    kind = f.get("kind", "none")
    risk_high, floor = dev_risk_high(m), m["type"] in FLOOR_TYPES
    is_qa = m["role"] == "qa"
    recommended = d["model"]
    if d["model"] == "haiku" and (risk_high or floor) and not is_qa:  # QA uses the minimum model table below
        if "model" in fixed:  # explicit instruction is honoured, but never silently
            warn.append("fixed_haiku_with_risk_high" if risk_high else f"fixed_model_below_floor:{m['type']}")
            if overrides is not None:
                overrides.append("model")
        else:
            warn.append("risk_high_haiku_elevated" if risk_high else f"model_floor:{m['type']}")
            d["model"] = "sonnet"
    # Parallel is downgraded by the guard rule below whether it came from GLiDE, the
    # fallback table, or an explicit --execution/--meta value (fixed values are not exempt).
    if d["execution"] == "parallel":
        # Guard rule, first match wins: role=qa -> single_agent; contracts != "frozen"
        # (incl. not_applicable) -> sequential; dependencies != "none" -> sequential;
        # no components (owner unknown) -> sequential; one owner only -> single_agent;
        # overlap with a batch sibling on shared components -> sequential.
        own = owners(m)
        why = ("qa" if m["role"] == "qa" else "contracts_unsettled" if m["contracts"] != "frozen"
               else "dependencies" if m["dependencies"] != "none" else "no_components" if not own
               else "single_owner" if len(own) == 1 else "batch_overlap" if conflict else "")
        if why:
            d["execution"] = "single_agent" if why in ("qa", "single_owner") else "sequential"
            warn.append(f"parallel_downgraded:{why}")
    esc = d["escalation"]
    if m["blockers"] or kind == "permission_denied":
        esc = "blocked"
    elif kind == "env":
        esc = "retry_same_model"
    elif kind == "ambiguity":
        esc = "request_clarification"
    elif kind in ("qa_fail", "test_fail") and f.get("attempts", 0) >= 2 and esc == "retry_same_model":
        esc = "upgrade_model"
    elif kind == "none" and esc in ("upgrade_model", "blocked"):  # no evidence: conservative
        esc = "retry_same_model" if esc == "upgrade_model" else "request_clarification"
        warn.append("escalation_normalized")
    if esc == "upgrade_model" and f.get("model_used") == "opus":
        esc = "blocked"
        warn.append("no_higher_model")
    if esc == "upgrade_model" and "model" not in fixed and f.get("model_used") in TIERS[:2]:
        if TIERS.index(d["model"]) <= TIERS.index(f["model_used"]):
            d["model"] = TIERS[TIERS.index(f["model_used"]) + 1]
            warn.append("model_bumped")
    d["escalation"] = esc
    if is_qa:
        _enforce_qa_minimum(m, d, warn, overrides, recommended)


def _enforce_qa_minimum(m: dict, d: dict, warn: list[str], overrides: list[str] | None, recommended: str) -> None:
    """effective model = strongest(recommended, minimum for effective QA risk). Runs after every
    source (live, cache, fallback, fixed), so none can bypass it."""
    risk, srcs = qa_risk(m)
    warn += [f"qa_risk_raised:{s}" for s in srcs]
    minimum, f = QA_MIN_MODEL[risk], m["failure"] or {}
    qa: dict[str, Any] = {"qa_risk": risk}
    cur = d["model"]
    if TIERS.index(cur) < TIERS.index(minimum):
        if "model" in m["fixed"]:
            if m["authorize"] and risk != "critical":  # critical minimum can never be waived
                warn.append("qa_downgrade_authorized")
                qa["authorized"] = True
            else:
                d["model"] = minimum
                qa["model_requested"] = cur
                warn.append(f"qa_model_override_denied:{risk}")
            if overrides is not None:
                overrides.append("model")
        else:
            d["model"] = minimum
            qa["recommended_model"] = recommended
            warn.append(f"qa_model_upgraded:{risk}")
    if risk == "high" and (f.get("attempts", 0) >= 2 or m["complexity"] == "high"):
        warn.append("qa_consider_opus")
    d["_qa"] = qa


# ---------------------------------------------------------------- transport
def _retry_after(exc: HTTPError) -> float | None:
    try:
        v = float(exc.headers.get("Retry-After")) if exc.headers else None
        return v if v is not None and v >= 0 else None
    except (TypeError, ValueError):
        return None


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HTTPError(req.full_url, code, "redirect refused", headers, fp)  # keep the key here


_OPENER = build_opener(_NoRedirect)


def urlopen(req, timeout):
    return _OPENER.open(req, timeout=timeout)


def call_glide(payload: dict, api_key: str, timeout: float) -> dict:
    """The only network function; replace to swap routing providers. Raises GlideError."""
    req = Request(API_URL, data=json.dumps(payload).encode(), method="POST",
                  headers={"X-API-Key": api_key, "Content-Type": "application/json"})
    try:
        with urlopen(req, timeout=timeout) as resp:
            raw = resp.read(MAX_BODY + 1)
        if len(raw) > MAX_BODY:
            raise GlideError("invalid_response")
        body = json.loads(raw)
    except HTTPError as exc:  # never echo provider bodies or credentials
        if 300 <= exc.code < 400:
            raise GlideError("redirect") from None
        raise GlideError(f"http_{exc.code}", _retry_after(exc)) from None
    except (TimeoutError, socket.timeout):
        raise GlideError("timeout") from None
    except URLError as exc:
        raise GlideError("timeout" if isinstance(exc.reason, (TimeoutError, socket.timeout)) else "network") from None
    except (ValueError, RecursionError):  # deeply nested provider JSON is an invalid response
        raise GlideError("invalid_response") from None
    if not isinstance(body, dict):
        raise GlideError("invalid_response")
    return body


def _num(v: Any) -> float | None:
    ok = isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
    return float(v) if ok else None


def _conf(v: Any) -> float | None:
    n = _num(v)
    return n if n is not None and 0.0 <= n <= 1.0 else None


def _int(v: Any) -> int | None:
    n = _num(v)
    return None if n is None else int(min(max(n, 0), 10**9))


def parse_answers(resp: Any, ask: list[str]) -> dict[str, list]:
    """Strict: every asked question must have an allowlisted choice, else ValueError."""
    answers = resp.get("answers") if isinstance(resp, dict) else None
    if not isinstance(answers, dict):
        raise ValueError("answers")
    out = {}
    for q in ask:
        a = answers.get(q)
        if not isinstance(a, dict) or not isinstance(a.get("choice"), str) or a["choice"] not in QUESTIONS[q][1]:
            raise ValueError(q)
        out[q] = [a["choice"], _conf(a.get("confidence"))]
    return out


@dataclass
class Ctx:
    api_key: str | None = None
    timeout: float = 15.0
    cache_path: Path | None = None
    log_path: Path | None = None
    use_cache: bool = True
    now: Callable[[], float] = time.time
    sleep: Callable[[float], None] = time.sleep
    transport: Callable[[dict, str, float], dict] | None = None
    root: Path = ROOT  # repo root for --reviewed / --check-reviewed (injectable for tests)

    def __post_init__(self):
        self.cache_path = self.cache_path or CACHE_DIR / "routing_cache.json"
        self.log_path = self.log_path or CACHE_DIR / "routing_log.jsonl"


def fetch(plan: dict, ctx: Ctx) -> dict:
    """Network only (thread-safe). At most one retry, only for 425/429/503 with wait <= 5 s."""
    send = ctx.transport or call_glide
    t0, err = time.monotonic(), "invalid_response"
    for attempt in (0, 1):
        try:
            resp = send(plan["payload"], ctx.api_key or "", ctx.timeout)
            ms = int((time.monotonic() - t0) * 1000)
            try:
                usage = resp.get("usage") if isinstance(resp.get("usage"), dict) else {}
                return {"answers": parse_answers(resp, plan["ask"]), "err": None, "ms": ms,
                        "usage": {"input_tokens": _int(usage.get("input_tokens")),
                                  "output_tokens": _int(usage.get("output_tokens"))}}
            except (ValueError, AttributeError):
                err = "invalid_response"
                break
        except GlideError as e:
            err = e.code
            ok = e.code in ("http_425", "http_429", "http_503") and e.retry_after is not None
            if attempt == 0 and ok and e.retry_after <= MAX_RETRY_AFTER:
                ctx.sleep(e.retry_after)
                continue
            break
        except Exception as e:  # noqa: BLE001 - transport bugs must still fall back safely
            err = "error:" + type(e).__name__
            break
    return {"answers": None, "err": err, "ms": int((time.monotonic() - t0) * 1000), "usage": {}}


def status(ctx: Ctx) -> dict:
    """Nonsecret readiness report. Never includes the key value, its length or a fingerprint."""
    cache, corrupt = load_cache(ctx.cache_path)
    rt = [r for r in read_log(ctx) if r.get("kind") == "routing"]
    recent = [r.get("source") for r in rt][-20:]
    counts = {s: recent.count(s) for s in ("glide", "cache", "fallback", "fixed")}
    no_key = sum(1 for r in rt if isinstance(r.get("warn"), list) and "fallback:no_key" in r["warn"])
    live = bool(ctx.api_key)
    return {"key": "set" if live else "NOT set", "live_calls_possible": live,
            "next_uncached_routing": "live" if live else "fallback (fallback:no_key)",
            "endpoint_host": urlsplit(API_URL).hostname, "cache_entries": len(cache),
            "cache_corrupt": corrupt, "last_20_routing_sources": counts, "no_key_fallbacks_logged": no_key,
            "hint": None if live else "export FASTINO_API_KEY in the shell that launches Claude Code, then restart the session (agents never read .env)"}


# ---------------------------------------------------------------- cache
def load_cache(path: Path) -> tuple[dict, bool]:
    if not path.exists():
        return {}, False
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and all(isinstance(v, dict) for v in data.values()):
            return data, False
    except (OSError, ValueError, RecursionError):  # deeply nested cache JSON is corrupt
        pass
    return {}, True


def save_cache(path: Path, entries: dict) -> None:
    if len(entries) > MAX_ENTRIES:
        newest = sorted(entries.items(), key=lambda kv: _num(kv[1].get("t")) or 0)[-MAX_ENTRIES:]
        entries = dict(newest)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(entries, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


# ---------------------------------------------------------------- metrics
def log_line(ctx: Ctx, rec: dict) -> None:
    try:  # allow_nan=False: a NaN/Infinity token can never reach the log file
        line = json.dumps(rec, separators=(",", ":"), allow_nan=False) + "\n"
    except ValueError:
        return  # metrics are best effort; the record is dropped, not written invalid
    try:
        p = ctx.log_path
        p.parent.mkdir(parents=True, exist_ok=True)
        if p.exists() and p.stat().st_size > LOG_MAX_BYTES:
            lines = p.read_text(encoding="utf-8").splitlines()
            tmp = p.with_name(p.name + f".{os.getpid()}.tmp")
            tmp.write_text("\n".join(lines[len(lines) // 2:]) + "\n", encoding="utf-8")
            os.replace(tmp, p)
        with p.open("a", encoding="utf-8") as fh:
            fh.write(line)
    except OSError:
        pass  # metrics are best effort


def read_log(ctx: Ctx) -> list[dict]:
    try:
        lines = ctx.log_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out = []
    for ln in lines:
        try:
            r = json.loads(ln)
            if isinstance(r, dict):
                out.append(r)
        except (ValueError, RecursionError):
            continue
    return out


def stats(ctx: Ctx) -> dict:
    rows = read_log(ctx)
    rt = [r for r in rows if r.get("kind") == "routing"]
    oc = [r for r in rows if r.get("kind") == "outcome"]
    glide = [r for r in rt if r.get("source") == "glide"]
    mean = lambda xs: round(sum(xs) / len(xs), 2) if xs else "n/a"  # noqa: E731
    passes = [r for r in oc if r.get("qa") == "PASS"]
    toks = [r["claude_tokens"] for r in oc if isinstance(r.get("claude_tokens"), (int, float))]
    out = {"routings": len(rt), "glide_calls": len(glide), "cache_hits": sum(r.get("source") == "cache" for r in rt),
           "qa_upgrades": sum("recommended_model" in r for r in rt),
           "fallbacks": sum(r.get("source") == "fallback" for r in rt),
           "overridden": sum(bool(r.get("overrides")) for r in rt),
           "models": {t: sum((r.get("decisions") or {}).get("model") == t for r in rt) for t in TIERS},
           "mean_latency_ms": mean([r["latency_ms"] for r in glide if isinstance(r.get("latency_ms"), (int, float))]),
           "est_routing_cost_usd_list_price": round(sum(r.get("est_cost_usd") or 0 for r in rt), 6),
           "qa": {v: sum(r.get("qa") == v for r in oc) for v in ("PASS", "FAIL", "BLOCKED")},
           "mean_cycles": mean([r["cycles"] for r in oc if isinstance(r.get("cycles"), (int, float))]),
           "escalation_rate": round(sum(bool(r.get("escalated")) for r in oc) / len(oc), 3) if oc else "n/a",
           "claude_tokens_per_qa_pass": round(sum(toks) / len(passes), 1) if toks and passes else "n/a"}
    return out


# ---------------------------------------------------------------- routing
def _result(m: dict, plan: dict, o: dict, src: str, corrupt: bool, conflicts: list[int] | None) -> dict:
    warn: list[str] = ["cache_corrupt"] if corrupt else []
    d = fallback_decisions(m)
    conf: dict[str, float | None] = {q: None for q in QUESTIONS}
    if o["err"]:
        warn.append(f"fallback:{o['err']}")
        src = "fallback"
    elif o["answers"]:
        for q, (choice, c) in o["answers"].items():
            d[q], conf[q] = choice, c
    d.update(plan["fixed"])
    requested, overrides = d["execution"], []
    apply_guards(m, d, warn, bool(conflicts), overrides)
    low = [q for q, c in conf.items() if c is not None and c < LOW_MARGIN]
    warn += [f"low_margin:{q}" for q in low[:1]]
    res = {**{k: d[k] for k in ("model", "specialist", "execution", "escalation")}, "confidence": conf,
           "source": src, "warn": warn, "key": plan["key"][:12]}
    if conflicts:
        res["conflicts_with"] = conflicts
    if requested == "parallel" and d["execution"] != "parallel":  # only parallel is ever downgraded
        res["execution_requested"] = "parallel"
    res["qa_required"] = True  # independent QA is always mandatory, never optional
    if overrides:  # explicit model override
        res["overrides"] = overrides
    if overrides or m["risk"] in ("high", "critical"):  # never omit or lower a high risk
        res["risk"] = m["risk"]
    qa = d.get("_qa")
    if qa:
        res["qa_risk"] = qa["qa_risk"]
        for k in ("recommended_model", "model_requested"):
            if k in qa:
                res[k] = qa[k]
        if qa.get("authorized"):
            res["qa_authorized"] = True
    return res


def route_many(metas: list[dict], ctx: Ctx) -> list[dict]:
    plans = [plan_for(m) for m in metas]
    cache, corrupt = load_cache(ctx.cache_path)  # --no-cache skips reads only
    corrupt = corrupt and ctx.use_cache
    outcomes: dict[str, dict] = {}
    todo: dict[str, dict] = {}
    for p in plans:
        k = p["key"]
        if k in outcomes or k in todo:
            continue
        e = cache.get(k)
        if not p["ask"]:
            outcomes[k] = {"answers": None, "err": None, "ms": 0, "usage": {}, "src": "fixed"}
        elif ctx.use_cache and e and _fresh(e, ctx.now()) and (ans := _valid_entry(e, p["ask"])):
            outcomes[k] = {"answers": ans, "err": None, "ms": 0, "usage": {}, "src": "cache"}
        elif not ctx.api_key:
            outcomes[k] = {"answers": None, "err": "no_key", "ms": 0, "usage": {}, "src": "fallback"}
        else:
            todo[k] = p
    if todo:
        with ThreadPoolExecutor(max_workers=min(WORKERS, len(todo))) as pool:
            for k, o in zip(todo, pool.map(lambda p: fetch(p, ctx), todo.values())):
                outcomes[k] = {**o, "src": "glide"}
        for k, o in outcomes.items():
            if k in todo and not o["err"]:
                cache[k] = {"t": ctx.now(), "a": o["answers"]}
        if any(not outcomes[k]["err"] for k in todo):
            try:
                save_cache(ctx.cache_path, cache)
            except OSError:
                pass
    seen: set[str] = set()
    results = []
    for i, (m, p) in enumerate(zip(metas, plans)):
        o = outcomes[p["key"]]
        src = "cache" if p["key"] in seen and o["src"] == "glide" else o["src"]
        seen.add(p["key"])
        conflicts = None
        if len(metas) > 1:
            conflicts = [j for j, n in enumerate(metas) if j != i and set(n["components"]) & set(m["components"])]
        r = _result(m, p, o, src, corrupt, conflicts)
        results.append(r)
        u = o["usage"] if src == "glide" else {}
        itok = u.get("input_tokens")
        log_line(ctx, {"kind": "routing", "ts": int(ctx.now()), "key": r["key"], "source": r["source"],
                       "latency_ms": o["ms"] if src == "glide" else 0, "input_tokens": itok,
                       "output_tokens": u.get("output_tokens"),
                       "est_cost_usd": itok * PRICE_PER_M / 1e6 if itok is not None else None,
                       "decisions": {k: r[k] for k in ("model", "specialist", "execution", "escalation")},
                       "risk": m["risk"], "overrides": r.get("overrides", []),
                       "warn": r["warn"], "error": o["err"],
                       **({"qa_risk": r["qa_risk"]} if "qa_risk" in r else {}),
                       **({"recommended_model": r["recommended_model"]} if "recommended_model" in r else {})})
        if src == "glide" and ctx.api_key:
            r["_usage"] = u
    return results


def _fresh(e: dict, now: float) -> bool:
    t = _num(e.get("t"))  # tampered, negative, future or non-numeric -> expired
    return t is not None and 0 <= t <= now and now - t <= TTL_S


def _valid_entry(e: dict, ask: list[str]) -> dict | None:
    """Return sanitized cached answers, or None if the entry is malformed."""
    a = e.get("a")
    if not isinstance(a, dict) or set(a) != set(ask):
        return None
    out = {}
    for q, v in a.items():
        if not isinstance(v, list) or len(v) != 2 or not isinstance(v[0], str) or v[0] not in QUESTIONS[q][1]:
            return None
        out[q] = [v[0], _conf(v[1])]
    return out


# ---------------------------------------------------------------- CLI
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="ValueScope GLiDE routing advisor (recommendation only).")
    p.add_argument("task", nargs="?", help="Task summary (truncated to 300 chars)")
    p.add_argument("--task-file", type=Path)
    p.add_argument("--context", default=None, help="Small relevant context (<= 600 chars)")
    p.add_argument("--risk", choices=(*ENUMS["risk"], *LEGACY_RISK))
    p.add_argument("--hazard", help="Comma-separated hazards: " + ",".join(HAZARDS))
    p.add_argument("--authorize-qa-below-min", action="store_true",
                   help="User-authorised exception: honour an explicit --model below the QA minimum (not for critical)")
    p.add_argument("--timeout", type=float, default=15.0)
    p.add_argument("--dry-run", action="store_true", help="Print the exact payload; no network, no key needed")
    p.add_argument("--meta", help="JSON object of structured metadata")
    p.add_argument("--meta-file", type=Path)
    p.add_argument("--type", choices=TYPES, dest="type_")
    p.add_argument("--components", help="Comma-separated: " + ",".join(OWNER))
    for k in ("complexity", "contracts", "dependencies", "testability", "role"):
        p.add_argument(f"--{k}", choices=ENUMS[k])
    p.add_argument("--specialist", choices=(*SPECIALISTS, "qa"))
    p.add_argument("--model", choices=TIERS, dest="model_")
    p.add_argument("--execution", choices=tuple(EXECUTIONS))
    p.add_argument("--batch", type=Path, help="JSON list of up to 12 metas")
    p.add_argument("--no-cache", action="store_true")
    p.add_argument("--clear-cache", action="store_true")
    p.add_argument("--pretty", action="store_true")
    p.add_argument("--verbose", action="store_true")
    p.add_argument("--stats", action="store_true")
    p.add_argument("--status", action="store_true",
                   help="Nonsecret live-routing readiness: key set/NOT set, cache size, recent routing sources")
    p.add_argument("--record-outcome", metavar="KEY")
    p.add_argument("--reviewed", help="With --record-outcome: comma list of repo-relative files QA reviewed")
    p.add_argument("--check-reviewed", metavar="KEY", help="fresh|stale|unreviewed for the last QA PASS of KEY")
    p.add_argument("--qa", choices=("PASS", "FAIL", "BLOCKED"))
    p.add_argument("--cycles", type=int)
    p.add_argument("--escalated", action="store_true")
    p.add_argument("--claude-tokens", type=int)
    p.add_argument("--duration-s", type=float)
    return p


def _obj(v: Any) -> dict:
    if not isinstance(v, dict):
        raise MetaError("meta must be an object")
    return v


def _parse_json(text: str | bytes) -> Any:
    try:
        return json.loads(text)
    except (ValueError, RecursionError):  # JSONDecodeError/UnicodeDecodeError are ValueErrors
        raise MetaError(MALFORMED) from None


def _read_json(path: Path) -> Any:
    with path.open("rb") as fh:
        data = fh.read(MAX_INPUT_BYTES + 1)
    if len(data) > MAX_INPUT_BYTES:
        raise MetaError("input too large")
    return _parse_json(data)


def _count(name: str, v: Any) -> int | None:
    if v is None:
        return None
    if isinstance(v, bool) or not isinstance(v, int) or v < 0:
        raise ValueError(f"invalid {name}")
    return v


def _duration(v: Any) -> float | None:
    if v is None:
        return None
    n = _num(v)  # None for bool, non-numbers, nan and inf
    if n is None or n < 0:  # rejects nan, inf, -inf and negatives
        raise ValueError("invalid duration_s")
    return n


MAX_REVIEWED = 50


def _safe_file(root: Path, rel: Any) -> Path:
    """Resolve a repo-relative regular file inside root, else raise ValueError."""
    if not isinstance(rel, str) or not rel or "\x00" in rel or rel.startswith(("/", "\\")):
        raise ValueError("invalid reviewed path")
    pp = Path(rel)
    if pp.is_absolute() or ".." in pp.parts or re.match(r"^[A-Za-z]:", rel):
        raise ValueError("invalid reviewed path")
    base = root.resolve()
    try:
        full = (base / pp).resolve(strict=True)
        full.relative_to(base)
    except (OSError, ValueError):
        raise ValueError("invalid reviewed path") from None
    if not full.is_file():
        raise ValueError("invalid reviewed path")
    return full


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _reviewed_hashes(ctx: Ctx, files: Any) -> dict[str, str]:
    if not isinstance(files, (list, tuple)) or not 1 <= len(files) <= MAX_REVIEWED:
        raise ValueError(f"reviewed must list 1-{MAX_REVIEWED} files")
    try:
        return {f: _sha(_safe_file(ctx.root, f)) for f in sorted(set(files))}
    except OSError:
        raise ValueError("invalid reviewed path") from None


def check_reviewed(ctx: Ctx, key: str) -> dict:
    """Compare the files of the latest QA PASS (with hashes) for KEY against their current bytes."""
    if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{1,64}", key):
        raise ValueError("invalid key")
    rows = [r for r in read_log(ctx) if r.get("kind") == "outcome" and r.get("key") == key[:12]
            and r.get("qa") == "PASS" and isinstance(r.get("reviewed"), dict) and r["reviewed"]]
    if not rows:
        return {"status": "unreviewed", "changed": []}
    changed = []
    for path, digest in rows[-1]["reviewed"].items():
        try:
            ok = _sha(_safe_file(ctx.root, path)) == digest
        except (OSError, ValueError):
            ok = False
        if not ok:
            changed.append(path)
    return {"status": "stale" if changed else "fresh", "changed": sorted(changed)}


def record_outcome(ctx: Ctx, key: str, qa: str, cycles: Any = None, escalated: bool = False,
                   claude_tokens: Any = None, duration_s: Any = None, reviewed: Any = None) -> dict:
    """Validate everything first; on any error raise ValueError and write nothing."""
    if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{1,64}", key):
        raise ValueError("invalid key")
    if qa not in ("PASS", "FAIL", "BLOCKED"):
        raise ValueError("invalid qa")
    row = {"kind": "outcome", "ts": int(ctx.now()), "key": key[:12], "qa": qa,
           "cycles": _count("cycles", cycles), "escalated": bool(escalated),
           "claude_tokens": _count("claude_tokens", claude_tokens), "duration_s": _duration(duration_s)}
    if reviewed is not None:
        row["reviewed"] = _reviewed_hashes(ctx, reviewed)
    log_line(ctx, row)
    return row


def _override_warning(m: dict, r: dict | None = None) -> str:
    r = r or {}
    if m["role"] == "qa" and "model_requested" in r:
        return (f"WARNING: --model {r['model_requested']} is below the QA minimum for risk {r['qa_risk']}; "
                f"minimum {r['model']} enforced. An explicit user authorisation (--authorize-qa-below-min) "
                "is needed for an exception; independent QA is still required.")
    if m["role"] == "qa" and r.get("qa_authorized"):
        return (f"WARNING: --authorize-qa-below-min honoured: QA model {r['model']} is below the minimum for "
                f"risk {r['qa_risk']}; independent QA is still required.")
    why = (["risk=high"] if m["risk"] == "high" else []) + (
        [f"below floor for {m['type']}"] if m["type"] in FLOOR_TYPES else [])
    return (f"WARNING: explicit --model haiku overrides routing guard ({' / '.join(why)}); "
            "independent QA is still required.")


def meta_from_args(a: argparse.Namespace) -> dict:
    raw: dict[str, Any] = {}
    if a.meta_file:
        raw.update(_obj(_read_json(a.meta_file)))
    if a.meta:
        if len(a.meta.encode("utf-8", "surrogateescape")) > MAX_INPUT_BYTES:
            raise MetaError("input too large")
        raw.update(_obj(_parse_json(a.meta)))
    text = a.task_file.read_text(encoding="utf-8") if a.task_file else a.task
    if text:
        raw["summary"] = text
    flags = {"risk": a.risk, "type": a.type_, "complexity": a.complexity, "contracts": a.contracts,
             "dependencies": a.dependencies, "testability": a.testability, "role": a.role,
             "specialist": a.specialist, "model": a.model_, "execution": a.execution, "context": a.context}
    raw.update({k: v for k, v in flags.items() if v is not None})
    if a.hazard is not None:
        raw["hazards"] = [h.strip() for h in a.hazard.split(",") if h.strip()]
    if a.authorize_qa_below_min:
        raw["authorize_qa_below_min"] = True
    if a.components is not None:
        raw["components"] = [c.strip() for c in a.components.split(",") if c.strip()]
    return normalize_meta(raw)


def emit(obj: Any, pretty: bool) -> None:
    print(json.dumps(obj, indent=2, allow_nan=False) if pretty
          else json.dumps(obj, separators=(",", ":"), allow_nan=False))


def main(argv: list[str] | None = None) -> int:
    try:
        return _main(argv)
    except RecursionError:  # any deep nesting reaching the top level is a clean input error
        print(f"error: {MALFORMED}", file=sys.stderr)
        return 2


def _main(argv: list[str] | None) -> int:
    parser = build_parser()
    a = parser.parse_args(argv)
    ctx = Ctx(api_key=os.environ.get("FASTINO_API_KEY") or None, timeout=a.timeout, use_cache=not a.no_cache)
    if a.stats:
        emit(stats(ctx), a.pretty)
        return 0
    if a.status:
        emit(status(ctx), a.pretty)
        return 0
    if a.check_reviewed:
        try:
            res = check_reviewed(ctx, a.check_reviewed)
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        emit(res, False)
        return 0 if res["status"] == "fresh" else 3
    if a.record_outcome:
        if not re.fullmatch(r"[0-9a-f]{1,64}", a.record_outcome) or not a.qa:
            parser.error("--record-outcome needs a hex KEY and --qa")
        try:
            record_outcome(ctx, a.record_outcome, a.qa, a.cycles, a.escalated, a.claude_tokens, a.duration_s,
                           [f.strip() for f in a.reviewed.split(",") if f.strip()] if a.reviewed else None)
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        return 0
    if a.clear_cache:
        try:
            save_cache(ctx.cache_path, {})
        except OSError:
            pass
        if not (a.task or a.task_file or a.meta or a.meta_file or a.batch):
            return 0
    try:
        if a.batch:
            items = _read_json(a.batch)
            if not isinstance(items, list) or not 1 <= len(items) <= MAX_BATCH:
                raise MetaError(f"batch must be a list of 1-{MAX_BATCH} metas")
            metas = [normalize_meta(i) for i in items]
        else:
            metas = [meta_from_args(a)]
    except MetaError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (OSError, ValueError):
        print("error: could not read or parse input", file=sys.stderr)
        return 2
    if a.dry_run:
        payloads = [plan_for(m)["payload"] if plan_for(m)["ask"] else {"note": "no request: all decisions fixed"}
                    for m in metas]
        print(json.dumps(payloads if a.batch else payloads[0], indent=2))
        return 0
    results = route_many(metas, ctx)
    for m, r in zip(metas, results):
        usage = r.pop("_usage", None)
        if a.verbose and usage:
            r["usage"] = usage
        if r.get("overrides"):  # human line on stderr only; stdout stays pure JSON
            print(_override_warning(m, r), file=sys.stderr)
    emit(results if a.batch else results[0], a.pretty)
    return 0


if __name__ == "__main__":
    sys.exit(main())
