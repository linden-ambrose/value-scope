#!/usr/bin/env node
// ValueScope LOCAL smoke test (M9). Plain Node >= 22, ESM, no dependencies.
//
// Starts `wrangler dev --local` (local workerd, local D1/queue simulation, throw-away persist dir) and asserts real HTTP
// behaviour. LOCAL ONLY: no Cloudflare account, no token, no remote binding, no provider traffic.
// Usage: node worker/scripts/local-smoke.mjs        (works from any cwd)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const SYNTH_TOKEN = "synthetic-smoke-token"; // synthetic, never a real secret; never printed
const HARD_TIMEOUT_MS = 120_000;
const READY_TIMEOUT_MS = 45_000;
const results = []; // { name, ok, note }
let persistDir = null;
let child = null;
let childOut = "";

// ---- safety guards ---------------------------------------------------------------------------------------------
function assertLocalArgs(args) {
  const joined = args.join(" ");
  if (joined.includes("--remote")) throw new Error("refusing to run: --remote present in wrangler args");
  const isDev = args[0] === "wrangler" && args[1] === "dev";
  const isMig = args[0] === "wrangler" && args[1] === "d1" && args[2] === "migrations" && args[3] === "apply";
  if (!isDev && !isMig) throw new Error("refusing to run: only `wrangler dev` and `wrangler d1 migrations apply` are allowed");
  if (!args.includes("--local")) throw new Error("refusing to run: --local missing");
}
if (process.argv.slice(2).some((a) => a.includes("--remote"))) {
  console.error("refusing to run: --remote is not accepted");
  process.exit(2);
}

// Minimal allowlisted environment: no provider keys, no Cloudflare credentials, nothing else leaks into the child.
const ENV_ALLOW = ["PATH", "HOME", "USER", "SHELL", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TERM", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"];
function childEnv() {
  const e = { WRANGLER_SEND_METRICS: "false", CI: "1", NO_COLOR: "1" };
  for (const k of ENV_ALLOW) if (process.env[k] !== undefined) e[k] = process.env[k];
  return e;
}

const scrub = (s) => s.split(SYNTH_TOKEN).join("[REDACTED]");

function record(name, ok, note = "") {
  results.push({ name, ok: Boolean(ok), note });
}
async function check(name, fn) {
  try {
    const note = await fn();
    record(name, true, typeof note === "string" ? note : "");
  } catch (e) {
    record(name, false, scrub(e instanceof Error ? e.message : String(e)).slice(0, 160));
  }
}
function must(cond, msg) {
  if (!cond) throw new Error(msg);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function killTree() {
  if (child && child.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  child = null;
}

let migChild = null; // the detached migration subprocess (killed with the dev child on every exit path)
function cleanup() {
  killTree();
  if (migChild !== null) {
    try { process.kill(-migChild.pid, "SIGKILL"); } catch { /* gone */ }
    migChild = null;
  }
  if (persistDir) {
    try { rmSync(persistDir, { recursive: true, force: true }); } catch { /* best effort */ }
    persistDir = null;
  }
}

function runOnce(args, timeoutMs) {
  assertLocalArgs(args);
  return new Promise((resolve) => {
    const p = spawn("npx", args, { cwd: WORKER_DIR, env: childEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
    migChild = p;
    let out = "";
    const t = setTimeout(() => { try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    p.on("close", (code) => { clearTimeout(t); if (migChild === p) migChild = null; resolve({ code, out }); });
  });
}

async function startDev(port, extraVars) {
  const args = ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--test-scheduled", "--persist-to", persistDir];
  for (const v of extraVars) args.push("--var", v);
  assertLocalArgs(args);
  childOut = "";
  child = spawn("npx", args, { cwd: WORKER_DIR, env: childEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.stdout.on("data", (d) => { childOut += d; });
  child.stderr.on("data", (d) => { childOut += d; });
  let exited = false;
  child.on("exit", () => { exited = true; });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) throw new Error("wrangler dev exited before becoming ready");
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) return;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev not ready within timeout");
}

async function stopDev() {
  killTree();
  await new Promise((r) => setTimeout(r, 300));
}

async function sleep(ms) { await new Promise((r) => setTimeout(r, ms)); }

// ---- scenarios -------------------------------------------------------------------------------------------------
async function phasePublic(base) {
  await check("a1 GET / serves SPA index.html from assets", async () => {
    const r = await fetch(`${base}/`);
    const t = await r.text();
    must(r.status === 200, `status ${r.status}`);
    must((r.headers.get("content-type") ?? "").includes("text/html"), "content-type not html");
    must(t.includes('id="app"'), "root div missing");
    must(r.headers.get("x-request-id") === null, "Worker code ran for /");
  });
  await check("a2 GET /search/abc SPA fallback, not Worker", async () => {
    const r = await fetch(`${base}/search/abc`);
    const t = await r.text();
    must(r.status === 200, `status ${r.status}`);
    must((r.headers.get("content-type") ?? "").includes("text/html"), "content-type not html");
    must(t.includes('id="app"'), "root div missing");
    must(r.headers.get("x-request-id") === null, "Worker code ran for deep link");
  });
  await check("b GET /api/health Worker JSON + X-Request-Id", async () => {
    const r = await fetch(`${base}/api/health`);
    const j = await r.json();
    must(r.status === 200 && j.ok === true, `status ${r.status}`);
    must((r.headers.get("content-type") ?? "").includes("application/json"), "not json");
    must(Boolean(r.headers.get("x-request-id")), "X-Request-Id missing");
  });
  await check("c1 GET /api/unknown => 404 Worker JSON envelope", async () => {
    const r = await fetch(`${base}/api/unknown`);
    const t = await r.text();
    must(r.status === 404, `status ${r.status}`);
    must((r.headers.get("content-type") ?? "").includes("application/json"), "not json (SPA swallowed it?)");
    must(Boolean(r.headers.get("x-request-id")), "X-Request-Id missing");
    JSON.parse(t);
  });
  const post = (body, extra = {}) =>
    fetch(`${base}/api/searches`, { method: "POST", headers: { "content-type": "application/json", ...extra }, body });
  await check("c2 POST /api/searches malformed body => 400", async () => {
    const r = await post("{not json");
    must(r.status === 400, `status ${r.status}`);
    must((r.headers.get("content-type") ?? "").includes("application/json"), "not json");
    JSON.parse(await r.text());
  });
  await check("c3 POST /api/searches oversize body => 413", async () => {
    const r = await post(JSON.stringify({ query: "x".repeat(5000) }));
    must(r.status === 413, `status ${r.status}`);
  });
  await check("d1 admin disabled (no token configured) => 404", async () => {
    const r = await fetch(`${base}/api/admin/stats`, { headers: { authorization: `Bearer ${SYNTH_TOKEN}` } });
    must(r.status === 404, `status ${r.status}`);
  });
}

// NOTE: with static assets and run_worker_first ["/api/*"], the documented /__scheduled test route is answered by the
// assets SPA fallback (HTML), so it never reaches the Worker. wrangler's /cdn-cgi/handler/scheduled route does.
async function scheduled(base, cron) {
  const r = await fetch(`${base}/cdn-cgi/handler/scheduled?cron=${cron}`, { signal: AbortSignal.timeout(30_000) });
  const t = (await r.text()).trim();
  return { status: r.status, body: t };
}

async function waitLog(needle) {
  for (let i = 0; i < 24; i++) {
    const line = childOut.split("\n").find((l) => l.includes(needle));
    if (line !== undefined) return line;
    await sleep(250);
  }
  return undefined;
}

async function phaseScheduled(base) {
  await check("e0 /__scheduled is swallowed by the SPA fallback (known; HTML, not the handler)", async () => {
    const r = await fetch(`${base}/__scheduled?cron=0+3+*+*+*`);
    const t = await r.text();
    must(r.status === 200 && t.includes('id="app"'), "unexpected: /__scheduled reached the Worker or changed");
  });
  await check("e1 scheduled */5 returns 200 and sweep_five_minute logged", async () => {
    const s = await scheduled(base, "*%2F5+*+*+*+*");
    must(s.status === 200 && s.body === "ok", `status ${s.status} body ${s.body.slice(0, 20)}`);
    must((await waitLog("sweep_five_minute")) !== undefined, "no sweep_five_minute log line");
  });
  await check("e2 scheduled hourly returns 200 and sweep_hourly + ops_snapshot logged", async () => {
    const s = await scheduled(base, "0+*+*+*+*");
    must(s.status === 200 && s.body === "ok", `status ${s.status} body ${s.body.slice(0, 20)}`);
    must((await waitLog("sweep_hourly")) !== undefined, "no sweep_hourly log line");
    must((await waitLog("ops_snapshot")) !== undefined, "no ops_snapshot log line");
  });
  await check("e3 scheduled daily 200 and sweep_daily mode dry_run (PRUNE_APPLY unset)", async () => {
    const s = await scheduled(base, "0+3+*+*+*");
    must(s.status === 200 && s.body === "ok", `status ${s.status} body ${s.body.slice(0, 20)}`);
    const line = await waitLog("sweep_daily");
    must(line !== undefined, "no sweep_daily log line captured");
    must(line.includes('"mode":"dry_run"'), "sweep_daily is not dry_run");
    must(!line.includes('"mode":"apply"'), "sweep_daily apply seen");
  });
}

async function phaseAdmin(base) {
  const get = (h) => fetch(`${base}/api/admin/stats`, { headers: h });
  const noStoreVary = (r) => {
    must((r.headers.get("cache-control") ?? "").includes("no-store"), "Cache-Control no-store missing");
    must((r.headers.get("vary") ?? "").toLowerCase().includes("authorization"), "Vary: Authorization missing");
  };
  await check("d2 admin no header => 401 (+no-store, Vary)", async () => {
    const r = await get({});
    must(r.status === 401, `status ${r.status}`);
    noStoreVary(r);
  });
  await check("d3 admin wrong token => 403", async () => {
    const r = await get({ authorization: "Bearer wrong-token-value" });
    must(r.status === 403, `status ${r.status}`);
    noStoreVary(r);
  });
  // Fresh DB: the budget period row is opened by the hourly sweep (phase 1 ran it); before that stats answers 503.
  await check("d4 admin correct token => 200 (+no-store, Vary)", async () => {
    const r = await get({ authorization: `Bearer ${SYNTH_TOKEN}` });
    must(r.status === 200, `status ${r.status}`);
    noStoreVary(r);
    await r.text();
  });
  await check("f POST admin/scraping enabled:true without IP_HASH_SALT => 400 readiness_blocked", async () => {
    const r = await fetch(`${base}/api/admin/scraping`, {
      method: "POST",
      headers: { authorization: `Bearer ${SYNTH_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    const t = await r.text();
    must(r.status === 400, `status ${r.status}`);
    must(t.includes("readiness_blocked"), "readiness_blocked missing");
    must(t.includes("ip_hash_salt_missing"), "ip_hash_salt_missing missing");
  });
  await check("d5 synthetic token never appears in wrangler output", async () => {
    must(!childOut.includes(SYNTH_TOKEN), "synthetic token found in child output");
  });
}

// ---- main ------------------------------------------------------------------------------------------------------
async function main() {
  const hard = setTimeout(() => {
    console.error("FAIL: hard 120 s timeout");
    cleanup();
    process.exit(2);
  }, HARD_TIMEOUT_MS);
  hard.unref();
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { cleanup(); process.exit(130); });
  process.on("exit", cleanup);

  persistDir = mkdtempSync(join(tmpdir(), "vs-smoke-"));
  const mig = await runOnce(["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", persistDir], 60_000);
  record("0 local D1 migrations apply (0001, 0002)", mig.code === 0, mig.code === 0 ? "" : `exit ${mig.code}: ${scrub(mig.out).trim().split("\n").slice(-3).join(" | ").slice(0, 200)}`);
  if (mig.code !== 0) return;

  // Phase 1: no ADMIN_TOKEN configured (public + admin-disabled + scheduled)
  const p1 = await freePort();
  try {
    await startDev(p1, []);
    const base = `http://127.0.0.1:${p1}`;
    await phasePublic(base);
    await phaseScheduled(base);
  } catch (e) {
    record("phase1 wrangler dev (no admin token)", false, scrub(String(e instanceof Error ? e.message : e)).slice(0, 160) + " | " + scrub(childOut).trim().split("\n").slice(-3).join(" | ").slice(0, 200));
  } finally {
    await stopDev();
  }

  // Phase 2: synthetic admin token passed with --var (never printed)
  const p2 = await freePort();
  try {
    await startDev(p2, [`ADMIN_TOKEN:${SYNTH_TOKEN}`]);
    await phaseAdmin(`http://127.0.0.1:${p2}`);
  } catch (e) {
    record("phase2 wrangler dev (synthetic admin token)", false, scrub(String(e instanceof Error ? e.message : e)).slice(0, 160) + " | " + scrub(childOut).trim().split("\n").slice(-3).join(" | ").slice(0, 200));
  } finally {
    await stopDev();
  }
}

let crashed = false;
try {
  await main();
} catch (e) {
  crashed = true;
  record("harness", false, scrub(e instanceof Error ? e.message : String(e)).slice(0, 160));
} finally {
  cleanup();
}
const w = Math.max(...results.map((r) => r.name.length));
console.log("\nValueScope local smoke (wrangler dev --local; no remote, no provider)\n");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(w)}${r.note ? "  " + r.note : ""}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed > 0 || crashed || results.length === 0 ? 1 : 0);
