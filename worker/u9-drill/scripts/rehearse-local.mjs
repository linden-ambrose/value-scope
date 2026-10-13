#!/usr/bin/env node
// U9 drill LOCAL rehearsal. Plain Node, no deps. LOCAL ONLY: wrangler dev --local, throw-away persist dir, no account, no network.
// Usage: node worker/u9-drill/scripts/rehearse-local.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DRILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = "wrangler.drill.example.jsonc";
const TOKEN = "synthetic-drill-token";
const MARKER = "rehearsal-" + Date.now().toString(36);
const READY_MS = 45_000;
const COLLECT_MS = 60_000;

if (process.argv.slice(2).some((a) => a.includes("--remote"))) {
  console.error("refusing to run: --remote is not accepted");
  process.exit(2);
}

const ENV_ALLOW = ["PATH", "HOME", "USER", "SHELL", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TERM", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"];
const env = { WRANGLER_SEND_METRICS: "false", CI: "1", NO_COLOR: "1" };
for (const k of ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];

let child = null;
let persistDir = null;
let out = "";
const results = [];
const rec = (name, ok, note = "") => results.push({ name, ok: Boolean(ok), note });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanup() {
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    try { child.kill("SIGKILL"); } catch { /* gone */ }
  }
  child = null;
  if (persistDir) {
    try { rmSync(persistDir, { recursive: true, force: true }); } catch { /* best effort */ }
    persistDir = null;
  }
}
process.on("exit", cleanup);
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { cleanup(); process.exit(130); });

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const events = () =>
  out.split("\n").map((l) => {
    const i = l.indexOf('{"event":"u9_');
    if (i < 0) return null;
    try { return JSON.parse(l.slice(i)); } catch { return null; }
  }).filter(Boolean);

async function main() {
  persistDir = mkdtempSync(join(tmpdir(), "vs-u9-"));
  const port = await freePort();
  // Run the wrangler binary directly (not via npx, which would hop to worker/ and let wrangler read worker/.env).
  let bin = null;
  for (let d = DRILL_DIR; d !== dirname(d); d = dirname(d)) {
    const c = join(d, "node_modules", "wrangler", "bin", "wrangler.js");
    if (existsSync(c)) { bin = c; break; }
  }
  if (bin === null) throw new Error("wrangler binary not found in node_modules");
  const args = [bin, "dev", "--local", "-c", CONFIG, "--port", String(port), "--ip", "127.0.0.1", "--persist-to", persistDir, "--var", `DRILL_TOKEN:${TOKEN}`];
  if (args.join(" ").includes("--remote") || !args.includes("--local")) throw new Error("unsafe args");
  child = spawn(process.execPath, args, { cwd: DRILL_DIR, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  let exited = false;
  child.on("exit", () => { exited = true; });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + READY_MS;
  let ready = false;
  while (Date.now() < deadline && !exited) {
    try { await fetch(`${base}/`, { signal: AbortSignal.timeout(2000) }); ready = true; break; } catch { await sleep(500); }
  }
  rec("wrangler dev --local ready", ready, ready ? "" : "not ready: " + out.split("\n").slice(-3).join(" | ").slice(0, 200));
  if (!ready) return;

  const unauth = await fetch(`${base}/drill/start`, { method: "POST" });
  rec("unauthenticated start => 401", unauth.status === 401, `status ${unauth.status}`);
  const get = await fetch(`${base}/drill/start`, { headers: { authorization: `Bearer ${TOKEN}` } });
  rec("GET => 404", get.status === 404, `status ${get.status}`);
  const big = await fetch(`${base}/drill/start`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "x".repeat(300) });
  rec("oversize body => 413", big.status === 413, `status ${big.status}`);

  const r = await fetch(`${base}/drill/start`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ marker: MARKER }),
  });
  const rb = await r.json().catch(() => ({}));
  rec("start => 200 {sent:1}", r.status === 200 && rb.sent === 1 && rb.marker === MARKER, `status ${r.status}`);
  const dup = await fetch(`${base}/drill/start`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ marker: MARKER }),
  });
  rec("duplicate marker => 409", dup.status === 409, `status ${dup.status}`);

  const end = Date.now() + COLLECT_MS;
  while (Date.now() < end) {
    if (events().some((e) => e.event === "u9_dlq")) break;
    await sleep(500);
  }
  await sleep(4000); // settle: catch any unexpected extra deliveries
  const ev = events().filter((e) => e.marker === MARKER);
  const deliveries = ev.filter((e) => e.event === "u9_delivery");
  const dlq = ev.filter((e) => e.event === "u9_dlq");
  const attempts = deliveries.map((e) => e.attempts);
  rec("primary attempts observed 1,2,3,4", JSON.stringify(attempts) === "[1,2,3,4]", `observed [${attempts.join(",")}]`);
  rec("exactly one u9_dlq after the 4th", dlq.length === 1 && deliveries.length === 4, `dlq=${dlq.length}`);
  rec("<= 5 u9_delivery events total", deliveries.length <= 5, `count=${deliveries.length}`);
  const times = deliveries.map((e) => e.now);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  rec("retry gaps roughly >= 2 s (informational)", gaps.length > 0 && gaps.every((g) => g >= 1500), `gaps ms [${gaps.join(",")}]`);
  if (dlq[0] && times.length) rec("DLQ gap after 4th (informational)", true, `${dlq[0].now - times[times.length - 1]} ms`);
  rec("token never printed", !out.includes(TOKEN));
}

try {
  await main();
} catch (e) {
  rec("harness", false, String(e instanceof Error ? e.message : e).split(TOKEN).join("[REDACTED]").slice(0, 200));
} finally {
  cleanup();
}
const w = Math.max(...results.map((r) => r.name.length));
console.log("\nU9 drill local rehearsal (wrangler dev --local; no remote)\n");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(w)}${r.note ? "  " + r.note : ""}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed > 0 || results.length === 0 ? 1 : 0);
