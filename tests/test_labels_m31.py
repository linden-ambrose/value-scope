"""M31 exporter: ``--source-keys`` emits ``valuescope.label_ingest.v2`` (per-product ``source_key``); without it v1 is unchanged."""
from __future__ import annotations

import json

import pytest

from test_labels_m29 import env, nolabel, run, usable  # noqa: F401  (env is a fixture)
from value_scope.labels import ingest_export as X

K0, K1 = "0" * 63 + "a", "b" * 64


def run_keys(env, products, keys, out="out.json", raw=None):
    tmp, mp = env
    inp = tmp / "in.json"
    inp.write_text(json.dumps({"products": products}))
    kp = tmp / "keys.json"
    kp.write_text(raw if raw is not None else json.dumps(keys))
    outp = tmp / out
    rc = X.main(["--manifest", str(mp), "--input", str(inp), "--output", str(outp), "--pipeline-version", "v1", "--source-keys", str(kp)])
    return rc, outp


def test_v2_shape_and_keys(env):
    rc, outp = run_keys(env, [usable("p1"), nolabel("p0")], {"p1": K1, "p0": K0})
    assert rc == 0
    b = json.loads(outp.read_text(encoding="utf-8"))
    assert b["schema"] == "valuescope.label_ingest.v2" and set(b) == {"schema", "pipeline_version", "products"}
    assert [(p["product_id"], p["source_key"]) for p in b["products"]] == [("p0", K0), ("p1", K1)]
    v1 = json.loads(run(env, [usable("p1"), nolabel("p0")], "v1.json")[1].read_text(encoding="utf-8"))
    # v2 = v1 + source_key per product, nothing else changes
    for p2, p1 in zip(b["products"], v1["products"]):
        assert {k: v for k, v in p2.items() if k != "source_key"} == p1


def test_v2_deterministic_canonical(env):
    _, o1 = run_keys(env, [usable("p1"), nolabel("p0")], {"p1": K1, "p0": K0}, "o1.json")
    _, o2 = run_keys(env, [nolabel("p0"), usable("p1")], {"p0": K0, "p1": K1}, "o2.json")
    assert o1.read_bytes() == o2.read_bytes()
    text = o1.read_text(encoding="utf-8")
    assert text == json.dumps(json.loads(text), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def test_v1_bytes_unchanged_without_flag(env):
    _, o = run(env, [usable("p1"), nolabel("p0")])
    b = json.loads(o.read_text(encoding="utf-8"))
    assert b["schema"] == "valuescope.label_ingest.v1"
    assert all("source_key" not in p for p in b["products"])
    tmp, mp = env
    doc = {"products": [usable("p1"), nolabel("p0")]}
    assert o.read_bytes() == X.canonical(X.build_bundle(mp, doc, "v1")).encode("utf-8")


@pytest.mark.parametrize("keys,raw", [
    ({"p1": K1}, None),                              # p0 lacks a key
    ({"p1": K1, "p0": K0, "p9": K1}, None),          # unknown id
    ({"p1": K1, "p0": K0.upper()}, None),            # uppercase
    ({"p1": K1, "p0": "a" * 63}, None),              # short
    ({"p1": K1, "p0": "a" * 65}, None),              # long
    ({"p1": K1, "p0": "g" * 64}, None),              # non-hex
    ({"p1": K1, "p0": None}, None),                  # null
    ({"p1": K1, "p0": 1}, None),                     # number
    (None, "[]"),                                    # not an object
    (None, "null"),
    (None, "{not json"),
])
def test_fail_closed(env, keys, raw):
    rc, outp = run_keys(env, [usable("p1"), nolabel("p0")], keys, raw=raw)
    assert rc == 2 and not outp.exists()


def test_missing_keys_file_fails_closed(env):
    tmp, mp = env
    inp = tmp / "in.json"
    inp.write_text(json.dumps({"products": [nolabel("p0")]}))
    outp = tmp / "out.json"
    rc = X.main(["--manifest", str(mp), "--input", str(inp), "--output", str(outp), "--pipeline-version", "v1", "--source-keys", str(tmp / "nope.json")])
    assert rc == 2 and not outp.exists()
