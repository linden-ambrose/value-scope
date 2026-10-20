"use strict";
const test = require("node:test");
const assert = require("node:assert");
const R = require("./retention.js");
const { runRetentionWith, defaultCfg_ } = require("./Code.gs");

const C = "ValueScope/Contact", H = "ValueScope/Legal-Hold";
const cfg = { contactLabel: C, legalHoldLabel: H, months: 3 };
const d = (s) => new Date(s);
const NOW = d("2026-10-20T12:00:00Z");

test("addCalendarMonths clamps to month end (UTC)", () => {
  assert.equal(R.addCalendarMonths(d("2025-11-30T10:00:00Z"), 3).toISOString(), "2026-02-28T10:00:00.000Z");
  assert.equal(R.addCalendarMonths(d("2023-11-30T10:00:00Z"), 3).toISOString(), "2024-02-29T10:00:00.000Z");
  assert.equal(R.addCalendarMonths(d("2026-05-31T00:00:00Z"), 3).toISOString(), "2026-08-31T00:00:00.000Z");
  assert.equal(R.addCalendarMonths(d("2026-03-31T00:00:00Z"), 3).toISOString(), "2026-06-30T00:00:00.000Z");
  assert.equal(R.addCalendarMonths(d("2026-11-15T00:00:00Z"), 3).toISOString(), "2027-02-15T00:00:00.000Z");
  assert.equal(R.addCalendarMonths(d("2024-02-29T00:00:00Z"), 12).toISOString(), "2025-02-28T00:00:00.000Z");
  assert.throws(() => R.addCalendarMonths(new Date("x"), 1));
});

test("exact boundary instant is eligible, one ms before is not", () => {
  const last = d("2026-07-20T12:00:00Z");
  assert.equal(R.isEligible(last, d("2026-10-20T12:00:00.000Z")), true);
  assert.equal(R.isEligible(last, d("2026-10-20T11:59:59.999Z")), false);
});

test("timezone: arithmetic is UTC, independent of local offset", () => {
  // 23:30 UTC on Jul 31 -> Oct 31 23:30 UTC, regardless of host timezone
  assert.equal(R.addCalendarMonths(d("2026-07-31T23:30:00Z"), 3).toISOString(), "2026-10-31T23:30:00.000Z");
});

test("invalid dates never eligible", () => {
  assert.equal(R.isEligible(null, NOW), false);
  assert.equal(R.isEligible(new Date("x"), NOW), false);
  assert.equal(R.isEligible(d("2020-01-01T00:00:00Z"), undefined), false);
});

const th = (o) => Object.assign({ labels: [C], lastMessageDate: d("2025-01-01T00:00:00Z"), inTrash: false, inSpam: false }, o);

test("classify: old contact thread is trashed; recent reply keeps it", () => {
  assert.equal(R.classifyThread(th({}), NOW, cfg), "trash");
  assert.equal(R.classifyThread(th({ lastMessageDate: d("2026-09-30T00:00:00Z") }), NOW, cfg), "keep_recent");
});

test("legal hold wins even when old", () => {
  assert.equal(R.classifyThread(th({ labels: [C, H] }), NOW, cfg), "keep_legal_hold");
  assert.equal(R.classifyThread(th({ labels: [C, "valuescope/legal-hold"] }), NOW, cfg), "keep_legal_hold");
  assert.equal(R.classifyThread(th({ labels: [C, H], lastMessageDate: null }), NOW, cfg), "keep_legal_hold");
});

test("fail closed on ambiguous input", () => {
  assert.equal(R.classifyThread(th({ lastMessageDate: undefined }), NOW, cfg), "skip_ambiguous");
  assert.equal(R.classifyThread(th({ lastMessageDate: new Date("x") }), NOW, cfg), "skip_ambiguous");
  assert.equal(R.classifyThread(th({ labels: undefined }), NOW, cfg), "skip_ambiguous");
  assert.equal(R.classifyThread(th({ labels: [C, 5] }), NOW, cfg), "skip_ambiguous");
  assert.equal(R.classifyThread(th({ inTrash: "?" }), NOW, cfg), "skip_ambiguous");
  assert.equal(R.classifyThread(null, NOW, cfg), "skip_ambiguous");
  assert.equal(R.classifyThread(th({}), NOW, { contactLabel: C }), "skip_ambiguous");
  assert.equal(R.classifyThread(th({}), new Date("x"), cfg), "skip_ambiguous");
});

test("unrelated, near-miss label, trash and spam are skipped", () => {
  assert.equal(R.classifyThread(th({ labels: ["Other"] }), NOW, cfg), "skip_not_contact");
  assert.equal(R.classifyThread(th({ labels: [] }), NOW, cfg), "skip_not_contact");
  assert.equal(R.classifyThread(th({ labels: ["valuescope/contact"] }), NOW, cfg), "skip_not_contact");
  assert.equal(R.classifyThread(th({ inTrash: true }), NOW, cfg), "skip_ambiguous");
  assert.equal(R.classifyThread(th({ inSpam: true }), NOW, cfg), "skip_ambiguous");
});

test("planRun and summarise", () => {
  const p = R.planRun([th({}), th({ labels: [C, H] }), th({ labels: [] }), th({ lastMessageDate: d("2026-10-01T00:00:00Z") })], NOW, cfg);
  assert.deepEqual(p.trashIndexes, [0]);
  assert.equal(p.counts.scanned, 4);
  const s = R.summarise(p.counts, "ok", true);
  assert.deepEqual(Object.keys(s).filter((k) => typeof s[k] === "string"), ["status"]);
  assert.equal(s.dryRun, true);
});

// ---- Fake Gmail harness ----
const SUBJ = "SENTINEL_SUBJECT_zq", FROM = "sentinel.sender@example.invalid", NAME = "SentinelPersonName";
function fakeThread(id, o) {
  o = o || {};
  const t = {
    id, subject: SUBJ, from: FROM, name: NAME,
    labels: o.labels || [C], date: o.date || d("2025-01-01T00:00:00Z"), trash: !!o.trash, spam: !!o.spam,
    getLabels() { return this.labels.map((n) => ({ getName: () => n })); },
    getLastMessageDate() { return this.date; },
    isInTrash() { return this.trash; },
    isInSpam() { return this.spam; },
    getFirstMessageSubject() { return SUBJ; }
  };
  return t;
}
function harness(threads, opts) {
  opts = opts || {};
  const h = { trashCalls: [], sleeps: [], logs: [], props: {}, clock: 1792497600000 /* 2026-10-20T12:00Z */, failures: opts.failures || 0 };
  const label = { getThreads: (s, m) => threads.filter((t) => t.labels.includes(C)).slice(s, s + m) };
  h.services = {
    gmail: {
      getUserLabelByName: (n) => (n === C ? (opts.noContact ? null : label) : n === H ? (opts.noHold ? null : {}) : null),
      moveThreadsToTrash(batch) {
        h.trashCalls.push(batch.length);
        if (h.failures > 0) { h.failures--; throw new Error("boom " + SUBJ); }
        batch.forEach((t) => { t.trash = true; });
      }
    },
    props: { setProperty: (k, v) => { h.props[k] = v; } },
    sleep: (ms) => h.sleeps.push(ms),
    log: (s) => h.logs.push(s),
    nowMs: () => { h.clock += opts.tick || 0; return h.clock; }
  };
  h.cfg = Object.assign(defaultCfg_(), { dryRun: false }, opts.cfg || {});
  return h;
}
const many = (n, o) => Array.from({ length: n }, (_, i) => fakeThread("t" + i, o));

test("default config is dry-run", () => {
  assert.equal(defaultCfg_().dryRun, true);
  assert.equal(defaultCfg_().batch, 100);
});

test("dry run never calls trash", () => {
  const h = harness(many(5), { cfg: { dryRun: true } });
  const s = runRetentionWith(h.services, h.cfg);
  assert.equal(h.trashCalls.length, 0);
  assert.equal(s.trash, 5);
  assert.equal(s.trashed, 0);
  assert.equal(JSON.parse(h.props.lastRunSummary).dryRun, true);
});

test("live run trashes in batches of 100", () => {
  const h = harness(many(250));
  const s = runRetentionWith(h.services, h.cfg);
  assert.deepEqual(h.trashCalls, [100, 100, 50]);
  assert.equal(s.trashed, 250);
  assert.equal(s.status, "ok");
});

test("missing contact or legal-hold label throws, trashes nothing", () => {
  for (const o of [{ noContact: true }, { noHold: true }]) {
    const h = harness(many(3), o);
    assert.throws(() => runRetentionWith(h.services, h.cfg));
    assert.equal(h.trashCalls.length, 0);
    assert.equal(JSON.parse(h.props.lastRunSummary).status, "error");
  }
});

test("held, recent, trashed, spam threads are not trashed", () => {
  const ts = [fakeThread("a", { labels: [C, H] }), fakeThread("b", { date: d("2026-10-10T00:00:00Z") }),
    fakeThread("c", { trash: true }), fakeThread("d", { spam: true }), fakeThread("e")];
  const h = harness(ts);
  runRetentionWith(h.services, h.cfg);
  assert.deepEqual(h.trashCalls, [1]);
  assert.equal(ts[4].trash, true);
  assert.equal(ts[0].trash, false);
});

test("time budget stop: incomplete and throws", () => {
  const h = harness(many(300), { tick: 100000, cfg: { timeBudgetMs: 250000 } });
  assert.throws(() => runRetentionWith(h.services, h.cfg), /incomplete/);
  assert.equal(JSON.parse(h.props.lastRunSummary).status, "incomplete");
});

test("batch error retries twice with backoff, then error and throw", () => {
  const h = harness(many(3), { failures: 99 });
  assert.throws(() => runRetentionWith(h.services, h.cfg), /error/);
  assert.equal(h.trashCalls.length, 3);
  assert.deepEqual(h.sleeps, [1000, 2000]);
  const s = JSON.parse(h.props.lastRunSummary);
  assert.equal(s.status, "error");
  assert.equal(s.failed_batches, 1);
});

test("transient batch error recovers", () => {
  const h = harness(many(3), { failures: 1 });
  const s = runRetentionWith(h.services, h.cfg);
  assert.equal(s.status, "ok");
  assert.equal(s.trashed, 3);
});

test("interruption recovery: re-run is idempotent, nothing trashed twice", () => {
  const ts = many(250);
  const h1 = harness(ts, { tick: 0 });
  // interrupt after first batch: budget check passes first time only
  let calls = 0;
  const realNow = h1.services.nowMs;
  h1.services.nowMs = () => (h1.trashCalls.length >= 1 ? realNow() + 10 ** 9 : realNow());
  assert.throws(() => runRetentionWith(h1.services, h1.cfg), /incomplete/);
  assert.deepEqual(h1.trashCalls, [100]);
  const h2 = harness(ts);
  const s = runRetentionWith(h2.services, h2.cfg);
  assert.equal(s.status, "ok");
  assert.equal(h2.trashCalls.reduce((a, b) => a + b, 0), 150);
  const h3 = harness(ts);
  const s3 = runRetentionWith(h3.services, h3.cfg);
  assert.equal(h3.trashCalls.length, 0);
  assert.equal(s3.trash, 0);
  void calls;
});

test("logs and props contain no subject, address or name", () => {
  const h = harness(many(3), { failures: 99 });
  assert.throws(() => runRetentionWith(h.services, h.cfg));
  const all = h.logs.join("\n") + h.props.lastRunSummary;
  for (const s of [SUBJ, FROM, NAME, "boom"]) assert.ok(!all.includes(s), s);
});

test("Code.gs source has no permanent-delete path", () => {
  const src = require("node:fs").readFileSync(__dirname + "/Code.gs", "utf8");
  assert.ok(!/Threads\.remove|\.deleteThread|Gmail\.Users|deleteLabel/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")));
});

test("installMonthlyTrigger is only defined, never called", () => {
  const fs = require("node:fs");
  for (const f of ["Code.gs", "retention.js"]) {
    const code = fs.readFileSync(__dirname + "/" + f, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const hits = code.match(/installMonthlyTrigger/g) || [];
    const defs = code.match(/function\s+installMonthlyTrigger\b/g) || [];
    assert.equal(hits.length, defs.length, f);
  }
});

const SAFE = (h) => {
  const all = h.logs.join("\n") + h.props.lastRunSummary;
  for (const s of [SUBJ, FROM, NAME, "boom", "kaput"]) assert.ok(!all.includes(s), s);
  const sum = JSON.parse(h.props.lastRunSummary);
  assert.equal(sum.status, "error");
  return sum;
};

test("label lookup throws: error summary, throw, no trash", () => {
  const h = harness(many(3));
  h.services.gmail.getUserLabelByName = () => { throw new Error("kaput " + SUBJ); };
  assert.throws(() => runRetentionWith(h.services, h.cfg));
  assert.equal(h.trashCalls.length, 0);
  assert.equal(SAFE(h).phase, "read");
});

test("getThreads throws mid-pagination: no trash", () => {
  const ts = many(150);
  const h = harness(ts);
  const orig = h.services.gmail.getUserLabelByName;
  h.services.gmail.getUserLabelByName = (n) => {
    const l = orig(n);
    return n === C ? { getThreads: (s, m) => { if (s > 0) throw new Error("kaput"); return l.getThreads(s, m); } } : l;
  };
  assert.throws(() => runRetentionWith(h.services, h.cfg));
  assert.equal(h.trashCalls.length, 0);
  const sum = SAFE(h);
  assert.equal(sum.phase, "read");
  assert.equal(sum.scanned, 100);
});

test("thread accessor throws: whole run aborts before any trashing", () => {
  const ts = many(5);
  ts[3].getLastMessageDate = () => { throw new Error("kaput"); };
  const h = harness(ts);
  assert.throws(() => runRetentionWith(h.services, h.cfg));
  assert.equal(h.trashCalls.length, 0);
  assert.equal(ts.filter((t) => t.trash).length, 0);
  SAFE(h);
  const ts2 = many(2);
  ts2[0].getLabels = () => { throw new Error("kaput"); };
  const h2 = harness(ts2);
  assert.throws(() => runRetentionWith(h2.services, h2.cfg));
  assert.equal(h2.trashCalls.length, 0);
});

test("batch failure after some batches: trashed-so-far recorded, re-run idempotent", () => {
  const ts = many(250);
  const h = harness(ts);
  let n = 0;
  const orig = h.services.gmail.moveThreadsToTrash;
  h.services.gmail.moveThreadsToTrash = (b) => { n++; if (n >= 2 && n <= 4) { h.trashCalls.push(b.length); throw new Error("boom"); } orig(b); };
  assert.throws(() => runRetentionWith(h.services, h.cfg));
  const sum = SAFE(h);
  assert.equal(sum.phase, "trash");
  assert.equal(sum.trashed, 100 + 50);
  assert.equal(sum.failed_batches, 1);
  const h2 = harness(ts);
  const s2 = runRetentionWith(h2.services, h2.cfg);
  assert.equal(s2.status, "ok");
  assert.equal(h2.trashCalls.reduce((a, b) => a + b, 0), 100);
});

test("load order: Code.gs loads before retention.js is defined", () => {
  const fs = require("node:fs"), vm = require("node:vm");
  const ctx = vm.createContext({ console });
  vm.runInContext(fs.readFileSync(__dirname + "/Code.gs", "utf8"), ctx); // must not throw
  vm.runInContext(fs.readFileSync(__dirname + "/retention.js", "utf8"), ctx);
  const h = harness(many(2));
  const s = vm.runInContext("runRetentionWith", ctx)(h.services, h.cfg);
  assert.equal(s.trashed, 2);
});
