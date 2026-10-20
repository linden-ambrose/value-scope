#!/usr/bin/env node
// ValueScope M30: ONE local command, label images -> PaddleOCR extraction -> local D1 -> real Worker API (docs/m30-plan.md).
// LOCAL ONLY: no Cloudflare account, no token, no remote binding, no provider. The pipeline's own traffic is 127.0.0.1 only.
// Wrangler metrics and the banner update check are switched off (WRANGLER_SEND_METRICS=false, WRANGLER_HIDE_BANNER=true); wrangler
// 4.149 has no switch for its error-path / compatibility-date-warning npm update check, which may attempt one registry lookup
// (non-fatal, nothing is sent about this project). .env loading is off (--env-file <empty temp file>, envFiles: []).
//
//   node worker/scripts/label-pipeline.mjs --manifest <file> [--persist-to <dir>] [--dry-run] [--summary <out.json>]
//        [--keep-server] [--demo-controls] [--cache-dir <dir> | --no-cache] [--ratio <numerator>/<denominator> ...]
//        [--fetch --allow-host <exact.host> ...] [--retry-limited] [--limited-ledger-dir <dir>]
//
// M32 (docs/m32-plan.md): manifest v2 may list {"url": "https://..."} images. They are downloaded ONLY with --fetch and >= 1
// --allow-host, by the Python acquisition adapter (value_scope/labels/acquire.py: allow-listed host, every resolved address
// globally routable, pinned IP + verified TLS, <= 3 re-validated redirects, byte / time / pixel caps, JPEG/PNG/WebP content
// checks), straight into the staging dir, on every run (re-hashed; OCR skipped on a key match). A failed download makes that
// product `fetch_failed` (not exported: D1 untouched for it); without --fetch it is `fetch_disabled` (no network). Deterministic
// extraction_limited results are retried on 3 runs per key, then `limited_suppressed` until the key changes or --retry-limited.
// URLs appear in the summary only as `<host>#<sha256(url)[:12]>`. The hidden --fetch-replay <dir> (tests / smoke only) swaps the
// socket/TLS layer for captured responses; all validation still runs. This script itself never opens a non-loopback connection.
//
// Flow (M31): Python `value_scope.labels.label_pipeline --validate-only` (strict manifest + environment preflight; exit 2 / 3,
// nothing touched) -> `wrangler d1 migrations apply DB --local --persist-to <dir>` -> stored source_keys read via getPlatformProxy
// (`readLabelSourceKeys`, read only) -> Python stage: per product stage images into the pipeline-owned temp dir, hash the staged
// copies, source_key = sha256(extraction cache_key + importer fingerprint) -> equal to the stored key => reused_stored (no OCR,
// no export, no import) -> else extract (existing product CLI, local result cache) -> complete results exported as bundle v2;
// incomplete ones are extraction_limited (never exported / imported / cached) -> unstage -> the REAL TS `parseLabelBundle` +
// `planLabelProduct` ([--dry-run stops here; it never reads D1]) -> idempotent local seed + real `ingestLabelBundle` (changed
// products only) on the SAME persisted D1 -> `wrangler dev --local` on a free 127.0.0.1 port -> HTTP checks -> JSON summary.
// The summary and D1 never carry absolute paths, file names, image bytes or OCR text.
// Exit: 0 ok; 1 a check failed (D1 may already be written); 2 input / bundle rejected; 3 environment / incomplete extraction
// (nothing imported or cached); 5 cleanup failed on an otherwise successful run (any other failure code takes precedence);
// 130 interrupted (children stopped, temp removed).
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WORKER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(WORKER_DIR, "..");
const CACHE_ROOT = join(REPO, ".cache");
const DEFAULT_PERSIST = join(CACHE_ROOT, "m30-label-pipeline", "d1");
const WRANGLER_BIN = join(REPO, "node_modules", ".bin", "wrangler");
const CONFIG = join(WORKER_DIR, "wrangler.jsonc");
const SUMMARY_SCHEMA = "valuescope.label_pipeline_summary.v1";
const SNAPSHOT = "local_label_pipeline"; // search_products.snapshot_id of the local seed (no provider snapshot exists)
const SEED_QUERY = "local label pipeline";
const CONTROL_ASIN = "B0M30CTRL1"; // --demo-controls: synthetic USDA-matched product without label evidence
const CONTROL_NID = "usda_fdc:m30demo1";
const READY_TIMEOUT_MS = 60_000;
const DAY = 86_400_000;
const EXIT_FAIL = 1, EXIT_INPUT = 2, EXIT_ENV = 3, EXIT_CLEANUP = 5, EXIT_SIGNAL = 130;
// M31 ephemeral staging: one pipeline-owned dir per run under the OS temp dir (created and marked by the Python stage)
const RUN_ID = `${process.pid}-${randomBytes(6).toString("hex")}`;
const STAGE_ROOT = realpathSync(tmpdir());
const STAGING_DIR = join(STAGE_ROOT, `vs-label-stage-${RUN_ID}`);
const DEFAULT_STAGING_CAP = 512 * 1024 * 1024;

// ---- safety guards ---------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
if (argv.some((a) => a.includes("--remote"))) {
  console.error("refusing to run: --remote is not accepted");
  process.exit(EXIT_INPUT);
}
// No Cloudflare credentials in this process (getPlatformProxy runs in-process) and no .env loading by wrangler.
for (const k of Object.keys(process.env)) if (/^(CLOUDFLARE_|CF_)/.test(k)) delete process.env[k];
Object.assign(process.env, { WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" });

const ENV_ALLOW = ["PATH", "HOME", "USER", "SHELL", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TERM", "XDG_CACHE_HOME", "XDG_CONFIG_HOME",
  "UV_CACHE_DIR", "VALUE_SCOPE_PADDLE_PYTHON", "VALUE_SCOPE_PADDLE_MODELS"];
function childEnv() {
  const e = { WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false", CI: "1", NO_COLOR: "1" };
  for (const k of ENV_ALLOW) if (process.env[k] !== undefined) e[k] = process.env[k];
  return e;
}
function assertLocalWrangler(args) {
  if (args.join(" ").includes("--remote")) throw new Error("refusing to run: --remote present in wrangler args");
  const isDev = args[0] === "dev";
  const isMig = args[0] === "d1" && args[1] === "migrations" && args[2] === "apply";
  if (!isDev && !isMig) throw new Error("refusing to run: only `wrangler dev` and `wrangler d1 migrations apply` are allowed");
  if (!args.includes("--local")) throw new Error("refusing to run: --local missing");
}

// ---- args ------------------------------------------------------------------------------------------------------
class Abort extends Error {
  constructor(code, stage, msg) { super(msg); this.code = code; this.stage = stage; }
}
function parseArgs(a) {
  const o = { manifest: null, persistTo: DEFAULT_PERSIST, dryRun: false, summary: null, keepServer: false, demoControls: false, cacheDir: null,
    noCache: false, ratios: [], testOcrStub: false, maxProductPaddleS: null, paddleStartupTimeoutS: null, stagingCapBytes: DEFAULT_STAGING_CAP,
    ingestSrc: null, testMaxVariantPixels: null, fetch: false, allowHosts: [], retryLimited: false, limitedLedgerDir: null, fetchReplay: null };
  const val = (i, f) => { if (i + 1 >= a.length || a[i + 1].startsWith("--")) throw new Abort(EXIT_INPUT, "args", `${f} needs a value`); return a[i + 1]; };
  for (let i = 0; i < a.length; i++) {
    const f = a[i];
    switch (f) {
      case "--manifest": o.manifest = resolve(val(i, f)); i++; break;
      case "--persist-to": o.persistTo = resolve(val(i, f)); i++; break;
      case "--summary": o.summary = resolve(val(i, f)); i++; break;
      case "--cache-dir": o.cacheDir = resolve(val(i, f)); i++; break;
      case "--ratio": {
        const m = /^([a-z0-9_]+)\/([a-z0-9_]+)$/.exec(val(i, f));
        if (m === null || m[1] === m[2]) throw new Abort(EXIT_INPUT, "args", "--ratio must be <numerator>/<denominator> nutrient keys");
        o.ratios.push([m[1], m[2]]); i++; break;
      }
      case "--max-product-paddle-s": o.maxProductPaddleS = val(i, f); i++; break; // tests: per-product extraction budget
      case "--paddle-startup-timeout-s": o.paddleStartupTimeoutS = val(i, f); i++; break; // tests: shorter warm-start wait
      case "--staging-cap-bytes": {
        const n = Number(val(i, f));
        if (!Number.isSafeInteger(n) || n <= 0) throw new Abort(EXIT_INPUT, "args", "--staging-cap-bytes must be a positive integer");
        o.stagingCapBytes = n; i++; break;
      }
      case "--ingest-src": o.ingestSrc = resolve(val(i, f)); i++; break; // tests only: a temp copy of worker/src (importer change)
      case "--test-max-variant-pixels": o.testMaxVariantPixels = val(i, f); i++; break; // tests only: force limited extractions
      case "--allow-host": o.allowHosts.push(val(i, f)); i++; break; // M32: exact lowercase hostname (validated by the Python stage)
      case "--limited-ledger-dir": o.limitedLedgerDir = resolve(val(i, f)); i++; break;
      case "--fetch-replay": o.fetchReplay = resolve(val(i, f)); i++; break; // smoke / tests only: captured responses, no network
      case "--fetch": o.fetch = true; break;
      case "--retry-limited": o.retryLimited = true; break;
      case "--dry-run": o.dryRun = true; break;
      case "--keep-server": o.keepServer = true; break;
      case "--demo-controls": o.demoControls = true; break;
      case "--no-cache": o.noCache = true; break;
      case "--test-ocr-stub": o.testOcrStub = true; break; // synthetic fixtures only (Tesseract stand-in, models recorded as a stub)
      default: throw new Abort(EXIT_INPUT, "args", `unknown argument ${f.slice(0, 40)}`);
    }
  }
  if (o.manifest === null) throw new Abort(EXIT_INPUT, "args", "--manifest is required");
  if (o.noCache && o.cacheDir !== null) throw new Abort(EXIT_INPUT, "args", "--cache-dir and --no-cache are exclusive");
  if (o.ingestSrc !== null) { // test-only: never the repo, only a temp dir holding a worker/src copy
    o.ingestSrc = realish(o.ingestSrc);
    const t = realish(tmpdir());
    if (!o.ingestSrc.startsWith(t + sep) || o.ingestSrc.startsWith(REPO + sep) || !existsSync(join(o.ingestSrc, "db", "label-ingest.ts"))) {
      throw new Abort(EXIT_INPUT, "args", "--ingest-src must be a temp-dir copy of worker/src (tests only)");
    }
  }
  const inside = (p, root) => p === root || p.startsWith(root + sep);
  o.persistTo = realish(o.persistTo); // symlinks resolved before the containment check
  const roots = [realish(CACHE_ROOT), realish(tmpdir())];
  if (!roots.some((r) => inside(o.persistTo, r))) {
    throw new Abort(EXIT_INPUT, "args", "--persist-to must be under the repo .cache/ or the OS temp dir");
  }
  if (o.limitedLedgerDir !== null) {
    o.limitedLedgerDir = realish(o.limitedLedgerDir);
    if (!roots.some((r) => inside(o.limitedLedgerDir, r))) throw new Abort(EXIT_INPUT, "args", "--limited-ledger-dir must be under the repo .cache/ or the OS temp dir");
  }
  // M32: network only with --fetch AND >= 1 --allow-host (the Python stage re-validates every rule, exit 2 on misuse)
  if (o.fetch && o.allowHosts.length === 0) throw new Abort(EXIT_INPUT, "args", "--fetch needs at least one --allow-host");
  if (!o.fetch && (o.allowHosts.length > 0 || o.fetchReplay !== null)) throw new Abort(EXIT_INPUT, "args", "--allow-host / --fetch-replay require --fetch");
  return o;
}

/** realpath of the nearest existing ancestor + the not-yet-existing rest. */
function realish(p) {
  const rest = [];
  let cur = resolve(p);
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) break;
    rest.unshift(cur.slice(up.length).replace(/^[\\/]+/, ""));
    cur = up;
  }
  return join(existsSync(cur) ? realpathSync(cur) : cur, ...rest);
}
/** A path for the summary: repo-relative when inside the repo, else a placeholder (never absolute). */
const showPath = (p) => (p.startsWith(REPO + sep) ? relative(REPO, p) : "<outside-repo>");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const round = (x) => Math.round(x * 1000) / 1000;

// ---- children ----------------------------------------------------------------------------------------------------
const live = new Set();
function killAll() {
  for (const p of live) {
    try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ }
    try { p.kill("SIGKILL"); } catch { /* gone */ }
  }
  live.clear();
}
/** Graceful stop of a detached child's process group (lets wrangler remove its temp dirs), SIGKILL after 5 s. */
async function stopChild(p) {
  if (!live.has(p)) return;
  const gone = new Promise((res) => p.once("exit", res));
  try { process.kill(-p.pid, "SIGTERM"); } catch { /* gone */ }
  await Promise.race([gone, new Promise((res) => setTimeout(res, 5000))]);
  try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ }
  live.delete(p);
}
// wrangler leaves bundle-* / dev-* dirs under worker/.wrangler/tmp when killed; remove only the ones this run created
const WRANGLER_TMP = join(WORKER_DIR, ".wrangler", "tmp");
const RUN_STARTED = Date.now();
const tmpBefore = new Set(existsSync(WRANGLER_TMP) ? readdirSync(WRANGLER_TMP) : []);
function cleanWranglerTmp() {
  if (!existsSync(WRANGLER_TMP)) return;
  for (const n of readdirSync(WRANGLER_TMP)) {
    if (tmpBefore.has(n) || !/^(bundle|dev|middleware-loader|proxy)-/.test(n)) continue;
    const p = join(WRANGLER_TMP, n);
    try { if (statSync(p).mtimeMs >= RUN_STARTED - 1000) rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
function runChild(cmd, args, cwd, timeoutMs) {
  return new Promise((res) => {
    let p;
    try {
      p = spawn(cmd, args, { cwd, env: childEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (e) {
      res({ code: null, out: String(e), timedOut: false });
      return;
    }
    live.add(p);
    let out = "";
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      try { process.kill(-p.pid, "SIGTERM"); } catch { /* gone */ } // the Python stage cleans its staging dir on SIGTERM
      setTimeout(() => { try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ } }, 5000).unref();
    }, timeoutMs);
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    p.on("error", (e) => { out += String(e); });
    p.on("close", (code) => { clearTimeout(t); live.delete(p); res({ code, out, timedOut }); });
  });
}
const tail = (s, n = 3) => s.trim().split("\n").slice(-n).join(" | ").replace(/(?:\/[^\s/|]+)+/g, "<path>").slice(0, 300);

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

// ---- TS module (the real validator / planner / importer) ---------------------------------------------------------
/**
 * Bundles the REAL importer from `srcRoot` (worker/src, or a test-only temp copy via --ingest-src) and returns the module plus the
 * importer fingerprint: sha256 over the sorted (logical relative path, bytes) of every source file in the import closure of
 * db/label-ingest.ts (esbuild metafile). Independent of absolute paths, timestamps, the bundle's own formatting and files outside
 * that closure (e.g. the read-only label-evidence.ts reader).
 */
async function loadTs(work, srcRoot = join(WORKER_DIR, "src")) {
  const require = createRequire(join(REPO, "package.json"));
  const esbuild = require("esbuild");
  const out = join(work, "label-ingest.mjs");
  const entry = join(srcRoot, "db", "label-ingest.ts");
  const res = await esbuild.build({
    stdin: {
      contents: `export { parseLabelBundle, planLabelProduct, ingestLabelBundle, labelNutritionId } from ${JSON.stringify(entry)};
export { NUTRIENT_REGISTRY } from ${JSON.stringify(join(srcRoot, "domain", "measures.ts"))};
export { readLabelSourceKeys } from ${JSON.stringify(join(srcRoot, "db", "label-evidence.ts"))};`,
      resolveDir: srcRoot, loader: "ts", sourcefile: "m30-entry.ts",
    },
    absWorkingDir: REPO, nodePaths: [join(REPO, "node_modules")], metafile: true,
    bundle: true, format: "esm", platform: "node", target: "node22", outfile: out, logLevel: "silent", write: true,
  });
  const inputs = res.metafile.inputs;
  const absOf = (k) => resolve(REPO, k);
  const start = Object.keys(inputs).find((k) => absOf(k) === entry);
  if (start === undefined) throw new Abort(EXIT_ENV, "importer", "importer entry not found in the bundle metafile");
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    for (const imp of inputs[queue.shift()].imports ?? []) {
      if (!imp.external && inputs[imp.path] !== undefined && !seen.has(imp.path)) { seen.add(imp.path); queue.push(imp.path); }
    }
  }
  const label = (abs) => (abs === srcRoot || abs.startsWith(srcRoot + sep) ? `worker/src/${relative(srcRoot, abs)}` : relative(REPO, abs)).split(sep).join("/");
  const files = [...seen].map((k) => [label(absOf(k)), readFileSync(absOf(k))]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const h = createHash("sha256");
  for (const [name, bytes] of files) h.update(`${name}\0`).update(bytes).update("\0");
  const mod = await import(pathToFileURL(out).href);
  return Object.assign(Object.create(null), mod, { importerFingerprint: h.digest("hex"), importerFiles: files.length });
}

// ---- D1 (local, persisted, same dir as wrangler dev) --------------------------------------------------------------
const FP_TABLES = ["products", "searches", "search_products", "label_evidence", "nutrition_records", "nutrition_nutrients", "nutrition_matches"];
async function fingerprint(db) {
  const h = createHash("sha256");
  for (const t of FP_TABLES) h.update(t + JSON.stringify((await db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()).results));
  return h.digest("hex");
}

function searchIdFor(asins, demo) {
  return `srch_${sha256(`m30-label-pipeline|${asins.join(",")}${demo ? "|demo-controls" : ""}`).slice(0, 20)}`;
}

/** Idempotent local seed: existing rows are never modified (ON CONFLICT DO NOTHING). No price, no packaging (both missing). */
function seedStatements(db, ts, { searchId, items, demo, now }) {
  const s = [];
  const prod = `INSERT INTO products (product_id, marketplace, identity_kind, identity_confidence, asin, asin_source, title, brand,
      first_seen_at, last_seen_at, metadata_fetched_at, latest_price_state) VALUES (?1, 'US', 'asin', 'high', ?2, 'record_field', ?3, NULL, ?4, ?4, ?4, 'missing')
    ON CONFLICT DO NOTHING`;
  for (const it of items) s.push(db.prepare(prod).bind(`asin:US:${it.asin}`, it.asin, it.title, now));
  if (demo) {
    s.push(db.prepare(prod).bind(`asin:US:${CONTROL_ASIN}`, CONTROL_ASIN, "Demo control (USDA-matched, no label image)", now));
    s.push(db.prepare(`INSERT INTO nutrition_records (nutrition_id, source, source_ref, basis_kind, fetched_at, expires_at)
      VALUES (?1, 'usda_fdc', 'm30demo1', 'per_100g', ?2, ?3) ON CONFLICT DO NOTHING`).bind(CONTROL_NID, now, now + 365 * DAY));
    for (const [key, info] of Object.entries(ts.NUTRIENT_REGISTRY)) {
      s.push(db.prepare(`INSERT INTO nutrition_nutrients (nutrition_id, nutrient_key, state, amount, unit, record_fetched_at)
        VALUES (?1, ?2, 'present', 50, ?3, ?4) ON CONFLICT DO NOTHING`).bind(CONTROL_NID, key, info.canonicalUnit, now));
    }
    s.push(db.prepare(`INSERT INTO nutrition_matches (product_id, nutrition_id, source, method, score, confidence, verified, matcher_version, matched_at, expires_at)
      VALUES (?1, ?2, 'usda_fdc', 'barcode_exact', 100, 'verified', 1, 'm30_demo', ?3, ?4) ON CONFLICT DO NOTHING`)
      .bind(`asin:US:${CONTROL_ASIN}`, CONTROL_NID, now, now + 365 * DAY));
  }
  const ids = [...items.map((it) => `asin:US:${it.asin}`), ...(demo ? [`asin:US:${CONTROL_ASIN}`] : [])];
  s.push(db.prepare(`INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested, status, listing_stage,
      nutrition_stage, products_total, nutrition_resolved, page_coverage, version, as_of, requested_at, listing_done_at, completed_at, updated_at)
    VALUES (?1, ?2, 'US', ?3, ?3, 1, 'complete', 'done', 'done', ?4, 0, 'unattributed', 1, ?5, ?5, ?5, ?5, ?5) ON CONFLICT DO NOTHING`)
    .bind(searchId, `US|${SEED_QUERY} ${searchId.slice(5, 13)}|1`, `${SEED_QUERY} ${searchId.slice(5, 13)}`, ids.length, now));
  ids.forEach((id, i) => s.push(db.prepare(`INSERT INTO search_products (search_id, position, product_id, page, position_on_page, attribution, snapshot_id)
    VALUES (?1, ?2, ?3, NULL, NULL, 'none', ?4) ON CONFLICT DO NOTHING`).bind(searchId, i + 1, id, SNAPSHOT)));
  return s;
}

const STATE_KEYS = ["present", "zero", "unavailable", "unmapped"];
function countStates(rows) {
  const c = Object.fromEntries(STATE_KEYS.map((k) => [k, 0]));
  for (const r of rows) c[r.state] = (c[r.state] ?? 0) + 1;
  return c;
}

async function storedState(db, pids) {
  const out = new Map();
  for (const pid of pids) {
    const ev = await db.prepare("SELECT state, reasons_json, nutrition_id FROM label_evidence WHERE product_id = ?1").bind(pid).first();
    const rows = ev?.nutrition_id ? (await db.prepare("SELECT nutrient_key, state, amount, unit FROM nutrition_nutrients WHERE nutrition_id = ?1")
      .bind(ev.nutrition_id).all()).results : [];
    out.set(pid, { state: ev?.state ?? null, reasons: ev ? JSON.parse(ev.reasons_json) : [], rows });
  }
  return out;
}

// ---- metric choice + HTTP checks ---------------------------------------------------------------------------------
/** Two (or more) nutrient-only ratios most label-usable products can answer (both operands stored present/zero, denominator > 0). */
function pickRatios(usableRows, allowed, n = 2) {
  const score = new Map();
  for (const rows of usableRows) {
    const ok = rows.filter((r) => (r.state === "present" || r.state === "zero") && allowed.has(r.nutrient_key));
    for (const a of ok) for (const b of ok) {
      if (a.nutrient_key === b.nutrient_key || !(b.state === "present" && b.amount > 0)) continue;
      const k = `${a.nutrient_key}/${b.nutrient_key}`;
      score.set(k, (score.get(k) ?? 0) + 1);
    }
  }
  const picked = [];
  for (const [k] of [...score].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))) {
    const [a, b] = k.split("/");
    if (picked.some(([x, y]) => x === b && y === a)) continue; // not the same ratio upside down
    picked.push([a, b]);
    if (picked.length === n) break;
  }
  return picked;
}

async function getJson(base, path) {
  const r = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(20_000) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

async function apiChecks(base, { searchId, eligible, ineligible, stored, ratios }) {
  const checks = [];
  const add = (name, ok, detail = {}) => checks.push({ name, ok: Boolean(ok), ...detail });
  const all = (b) => [...(b?.ranked ?? []), ...(b?.unrankable ?? [])];
  const codesOf = (b, id) => (all(b).find((x) => x.productId === id)?.reasons ?? []).map((r) => r.code);
  const reg = await getJson(base, "/api/metrics/registry");
  const allowed = new Set((reg.body?.nutrients ?? []).map((n) => n.key));
  const usableRows = eligible.map((id) => stored.get(id)?.rows ?? []);
  const chosen = ratios.length > 0 ? ratios : pickRatios(usableRows, allowed);
  let rankedRatios = 0;
  for (const [num, den] of chosen) {
    const { status, body } = await getJson(base, `/api/searches/${searchId}/metrics?numerator=${num}&denominator=${den}`);
    const ranked = body?.ranked ?? [];
    const leaked = ranked.filter((x) => !eligible.includes(x.productId)).map((x) => x.productId);
    // every operand of a ranked item is the product's own stored present / zero label row (never unmapped / withheld / USDA)
    const badOperands = [];
    for (const x of ranked) {
      const rows = stored.get(x.productId)?.rows ?? [];
      for (const o of x.operands) {
        const r = rows.find((y) => y.nutrient_key === o.key);
        const okRow = r !== undefined && (r.state === "present" || r.state === "zero") && Math.abs((r.amount ?? NaN) - o.amount) <= 1e-9 * Math.max(1, Math.abs(o.amount));
        if (!okRow || o.source !== "label_extraction" || o.verification !== "unverified") badOperands.push(`${x.productId.slice(-10)}:${o.key}`);
      }
    }
    const ok = status === 200 && ranked.length > 0 && leaked.length === 0 && badOperands.length === 0;
    if (ok) rankedRatios++;
    const why = {};
    for (const x of body?.unrankable ?? []) for (const c of x.reasons) why[c.code] = (why[c.code] ?? 0) + 1;
    add(`metrics ${num}/${den}`, ok, { kind: "nutrient_ratio", status, ranked: ranked.length, unrankable: (body?.unrankable ?? []).length, unrankable_codes: why,
      ranked_asins: ranked.map((x) => x.productId.slice(-10)), leaked_asins: leaked.map((x) => x.slice(-10)), bad_operands: badOperands });
  }
  // auto mode: >= 2 ratios must rank (C2); explicit --ratio mode: every requested ratio must rank (one is allowed)
  const explicit = ratios.length > 0;
  add(explicit ? "label products rank in every requested nutrient-only ratio" : "label products rank in >= 2 nutrient-only ratios",
    explicit ? rankedRatios === chosen.length : rankedRatios >= 2, { kind: "acceptance", mode: explicit ? "explicit" : "auto", ratios_ranked: rankedRatios, ratios_tried: chosen.length });
  const ref = chosen[0]?.[0] ?? "protein";
  for (const [den, code] of [["price", "unverifiable"], ["net_mass_g", "package_quantity_unverified"]]) {
    const { status, body } = await getJson(base, `/api/searches/${searchId}/metrics?numerator=${ref}&denominator=${den}`);
    const ranked = body?.ranked ?? [];
    const missing = eligible.filter((id) => !codesOf(body, id).includes(code)).map((x) => x.slice(-10));
    add(`metrics ${ref}/${den} blocked`, status === 200 && ranked.length === 0 && missing.length === 0,
      { kind: den === "price" ? "price_blocked" : "net_mass_blocked", status, ranked: ranked.length, expected_code: code, eligible_without_code: missing });
  }
  {
    const [num, den] = chosen[0] ?? ["magnesium", "sodium"];
    const { body } = await getJson(base, `/api/searches/${searchId}/metrics?numerator=${num}&denominator=${den}`);
    const wrong = ineligible.filter((id) => !codesOf(body, id).includes("no_nutrition_match")).map((x) => x.slice(-10));
    add("ineligible products (no label, unusable, failed, USDA-only control) do not rank", wrong.length === 0 && ineligible.every((id) => !(body?.ranked ?? []).some((x) => x.productId === id)),
      { kind: "ineligible_excluded", checked: ineligible.length, wrong_asins: wrong });
  }
  const s = await getJson(base, `/api/searches/${searchId}`);
  add("GET /api/searches/{id}", s.status === 200 && s.body?.search?.searchId === searchId,
    { kind: "search", status: s.status, search_status: s.body?.search?.status ?? null, results_items: s.body?.results?.items?.length ?? null });
  return checks;
}

/** An empty env file inside the temp work dir: wrangler then loads no .env file (global --env-file flag, wrangler 4.149). */
function emptyEnv(work) {
  const p = join(work, "empty.env");
  if (!existsSync(p)) writeFileSync(p, "");
  return p;
}
async function startDev(persist, port, envFile) {
  const args = ["dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", persist, "--config", CONFIG, "--env-file", envFile];
  assertLocalWrangler(args);
  const p = spawn(WRANGLER_BIN, args, { cwd: WORKER_DIR, env: childEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  live.add(p);
  let out = "";
  let exited = false;
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { out += d; });
  p.on("exit", () => { exited = true; live.delete(p); });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`wrangler dev exited before becoming ready: ${tail(out)}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) return p;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev not ready within timeout");
}

// ---- M32 acquisition passthrough -----------------------------------------------------------------------------------
/** Outcomes that never reach the bundle: no source_key is reported and stored D1 evidence is left as it was. */
const NOT_PROCESSED = new Set(["source_unavailable", "extraction_limited", "fetch_failed", "fetch_disabled", "limited_suppressed"]);
const fetchArgs = (o) => (o.fetch ? ["--fetch", ...o.allowHosts.flatMap((h) => ["--allow-host", h]),
  ...(o.fetchReplay !== null ? ["--fetch-replay", o.fetchReplay] : [])] : []);
const REF_RE = /^[a-z0-9.-]{1,253}#[0-9a-f]{12}$/;
/** Per-product acquisition stats; refs are already `<host>#<sha256(url)[:12]>`, anything else is replaced (never a URL / query). */
function redactAcq(a) {
  if (a === null || typeof a !== "object") return { images: 0, bytes_downloaded: 0, fetch_ms: 0, failures: [] };
  return { images: a.images ?? 0, bytes_downloaded: a.bytes_downloaded ?? 0, fetch_ms: a.fetch_ms ?? 0,
    failures: (a.failures ?? []).map((x) => ({ ref: REF_RE.test(String(x?.ref)) ? x.ref : "<redacted>", reason: /^[a-z_]{1,32}$/.test(String(x?.reason)) ? x.reason : "other" })) };
}

// ---- main ------------------------------------------------------------------------------------------------------
const pyBase = (work) => ["run", "--no-sync", "--offline", "python", "-m", "value_scope.labels.label_pipeline", "--work-dir", work];
function pyAbort(r, what) {
  const msg = r.timedOut ? `${what} stage timed out` : (/error: (.*)/.exec(r.out)?.[1] ?? tail(r.out)).replace(/(?:\/[^\s/]+)+/g, "<path>").slice(0, 300);
  if (r.code === 2) return new Abort(EXIT_INPUT, "manifest", msg);
  if (r.code === 4) return new Abort(EXIT_INPUT, "export", msg);
  if (r.code === 3) return new Abort(EXIT_ENV, "environment", msg);
  if (r.code !== null && r.code > 128) return new Abort(EXIT_SIGNAL, "interrupted", msg);
  return new Abort(EXIT_ENV, "extraction", msg);
}
async function withProxy(persistTo, fn) {
  const require = createRequire(join(REPO, "package.json"));
  const { getPlatformProxy } = require("wrangler");
  const proxy = await getPlatformProxy({ configPath: CONFIG, persist: { path: join(persistTo, "v3") }, remoteBindings: false, envFiles: [] });
  try { return await fn(proxy.env.DB); } finally { await proxy.dispose(); }
}

async function main(summary, work) {
  const t0 = Date.now();
  const lap = (k, t) => { summary.durations[k] = round((Date.now() - t) / 1000); };
  const o = parseArgs(argv);
  summary.mode = o.dryRun ? "dry_run" : "full";
  summary.d1.persist = o.dryRun ? null : showPath(o.persistTo);
  // preflight (node side): nothing has been written yet
  if (spawnSync("uv", ["--version"], { env: childEnv(), stdio: "ignore" }).status !== 0) throw new Abort(EXIT_ENV, "preflight", "uv not found on PATH");
  if (!o.dryRun && !existsSync(WRANGLER_BIN)) throw new Abort(EXIT_ENV, "preflight", "wrangler not installed in node_modules (no install is attempted)");
  if (!existsSync(o.manifest)) throw new Abort(EXIT_INPUT, "manifest", "manifest file not found");

  // 1. strict manifest structure (exit 2) + environment preflight (exit 3) before anything touches D1
  let t = Date.now();
  const v = await runChild("uv", [...pyBase(work), "--manifest", o.manifest, "--validate-only", ...(o.testOcrStub ? ["--test-ocr-stub"] : []), ...fetchArgs(o)],
    REPO, 120_000);
  if (v.code !== 0) throw pyAbort(v, "validation");
  const asins = JSON.parse(readFileSync(join(work, "validated.json"), "utf8")).asins;
  const pids = asins.map((a) => `asin:US:${a}`);
  lap("validate_s", t);
  const ts = await loadTs(work, o.ingestSrc ?? join(WORKER_DIR, "src"));
  summary.importer = { fingerprint: ts.importerFingerprint, files: ts.importerFiles, source: o.ingestSrc ? "test_copy" : "worker/src" };

  // 2. local D1 (not in --dry-run): migrations, then the stored source keys = the D1 nutrient cache lookup (read only)
  let storedKeys = new Map();
  if (!o.dryRun) {
    t = Date.now();
    mkdirSync(o.persistTo, { recursive: true });
    const migArgs = ["d1", "migrations", "apply", "DB", "--local", "--persist-to", o.persistTo, "--config", CONFIG, "--env-file", emptyEnv(work)];
    assertLocalWrangler(migArgs);
    const mig = await runChild(WRANGLER_BIN, migArgs, WORKER_DIR, 120_000);
    if (mig.code !== 0) throw new Abort(EXIT_ENV, "migrations", `local D1 unavailable: ${mig.timedOut ? "timeout" : tail(mig.out)}`);
    lap("migrations_s", t);
    t = Date.now();
    await withProxy(o.persistTo, async (db) => {
      summary.d1.fingerprint_before = await fingerprint(db);
      storedKeys = await ts.readLabelSourceKeys(db, pids);
    });
    lap("stored_keys_s", t);
  }
  const keysFile = join(work, "stored-keys.json");
  // a stored extraction_unavailable row (legacy) is never reusable: it is always retried
  writeFileSync(keysFile, JSON.stringify(Object.fromEntries([...storedKeys]
    .filter(([, x]) => typeof x.sourceKey === "string" && x.state !== "extraction_unavailable").map(([k, x]) => [k, x.sourceKey]))));

  // 3. Python: per product stage -> hash -> (same stored key: reused_stored) -> product CLI (cached) -> v2 export -> unstage
  t = Date.now();
  const py = [...pyBase(work), "--manifest", o.manifest, "--stored-keys", keysFile, "--stage-root", STAGE_ROOT, "--run-id", RUN_ID,
    "--owner-pid", String(process.pid), "--staging-cap-bytes", String(o.stagingCapBytes), "--importer-fingerprint", ts.importerFingerprint];
  if (o.testMaxVariantPixels !== null) py.push("--test-max-variant-pixels", o.testMaxVariantPixels);
  if (o.noCache) py.push("--no-cache"); else if (o.cacheDir) py.push("--cache-dir", o.cacheDir);
  if (o.testOcrStub) py.push("--test-ocr-stub");
  if (o.maxProductPaddleS !== null) py.push("--max-product-paddle-s", o.maxProductPaddleS);
  py.push(...fetchArgs(o));
  if (o.retryLimited) py.push("--retry-limited");
  if (o.limitedLedgerDir !== null) py.push("--limited-ledger-dir", o.limitedLedgerDir);
  if (o.paddleStartupTimeoutS !== null) py.push("--paddle-startup-timeout-s", o.paddleStartupTimeoutS);
  const r = await runChild("uv", py, REPO, 300_000 + 200 * 600_000);
  lap("extract_total_s", t);
  if (r.code !== 0 && r.code !== EXIT_CLEANUP) {
    try { summary.cleanup.errors.push(...JSON.parse(readFileSync(join(work, "cleanup.json"), "utf8")).errors); } catch { /* none written */ }
    throw pyAbort(r, "extraction");
  }
  const ex = JSON.parse(readFileSync(join(work, "extract.json"), "utf8"));
  const bundleText = readFileSync(join(work, "bundle.json"), "utf8");
  Object.assign(summary, { ocr_mode: ex.ocr_mode, pipeline_version: ex.pipeline_version, bundle_sha256: sha256(bundleText), cache: ex.cache,
    limits: ex.limits, ocr: ex.ocr, staging: ex.staging, acquisition: ex.acquisition ?? null, limited_retry: ex.limited_retry ?? null });
  summary.cleanup.errors.push(...ex.cleanup.errors);
  Object.assign(summary.durations, ex.durations);

  // 4. the real TS validator + planner (dry-run stops after this)
  t = Date.now();
  const bundle = JSON.parse(bundleText);
  let plans;
  try {
    ts.parseLabelBundle(bundle);
    plans = new Map(bundle.products.map((p) => [p.product_id, ts.planLabelProduct(p)]));
  } catch (e) {
    throw new Abort(EXIT_INPUT, "bundle_validation", String(e?.message ?? e).slice(0, 300));
  }
  lap("ts_validate_s", t);
  const items = ex.products.map((p) => ({ asin: p.asin, title: ex.titles?.[p.asin] ?? null }));
  const searchId = searchIdFor(items.map((x) => x.asin), o.demoControls);
  summary.search_id = o.dryRun ? null : searchId;
  const view = (stored) => ex.products.map((p) => {
    const plan = plans.get(p.product_id) ?? null;
    const st = stored?.get(p.product_id) ?? null;
    const had = storedKeys.has(p.product_id);
    const state = st?.state ?? plan?.state ?? null;
    let outcome = p.outcome;
    if (plan !== null) outcome = state === "label_usable" ? "label_usable" : p.outcome === "label_usable" ? "label_unusable" : p.outcome;
    const out = { ...p, acquisition: redactAcq(p.acquisition), outcome, stored_state: st?.state ?? null, reasons: st && plan ? st.reasons : plan ? plan.reasons : p.reasons,
      warnings: plan ? plan.warnings : p.warnings, stored_nutrients: st ? countStates(st.rows) : plan ? countStates(plan.rows) : null };
    if (NOT_PROCESSED.has(p.outcome)) {
      out.source_key = null; // never a guessed hash
      out.stored_evidence = had ? "retained_not_reconfirmed" : "none";
    }
    return out;
  });
  if (o.dryRun) {
    summary.products = view(null);
    summary.ok = true;
    summary.durations.total_s = round((Date.now() - t0) / 1000);
    return 0;
  }

  // 5. seed + ingest (only the processed products; reused / source_unavailable ones are not in the bundle) on the same D1
  t = Date.now();
  let stored;
  await withProxy(o.persistTo, async (db) => {
    await db.batch(seedStatements(db, ts, { searchId, items, demo: o.demoControls, now: Date.now() }));
    if (bundle.products.length > 0) {
      const res = await ts.ingestLabelBundle(db, { now: () => Date.now() }, bundle);
      summary.ingest = { products: res.products, written: res.written, unchanged: res.unchanged };
    } else {
      summary.ingest = { products: 0, written: 0, unchanged: 0 };
    }
    stored = await storedState(db, pids);
    const after = await fingerprint(db);
    summary.d1.changed = summary.d1.fingerprint_before !== after;
    summary.d1.fingerprint_after = after;
  });
  lap("seed_ingest_s", t);
  summary.products = view(stored);
  if (o.demoControls) summary.controls = [{ asin: CONTROL_ASIN, product_id: `asin:US:${CONTROL_ASIN}`, kind: "usda_matched_no_label" }];

  // 6. wrangler dev --local on the same persist dir -> real HTTP checks (eligibility = what D1 now holds)
  t = Date.now();
  const port = await freePort();
  const dev = await startDev(o.persistTo, port, emptyEnv(work));
  lap("server_start_s", t);
  t = Date.now();
  const eligible = summary.products.filter((p) => p.stored_state === "label_usable").map((p) => p.product_id);
  const ineligible = [...summary.products.filter((p) => p.stored_state !== "label_usable").map((p) => p.product_id), ...(o.demoControls ? [`asin:US:${CONTROL_ASIN}`] : [])];
  try {
    summary.api.checks = await apiChecks(`http://127.0.0.1:${port}`, { searchId, eligible, ineligible, stored, ratios: o.ratios });
  } finally {
    lap("api_checks_s", t);
    if (!o.keepServer) await stopChild(dev);
  }
  summary.ok = summary.api.checks.length > 0 && summary.api.checks.every((c) => c.ok);
  summary.durations.total_s = round((Date.now() - t0) / 1000);
  if (o.keepServer) {
    writeSummary(summary, o.summary);
    console.error(`server kept running at http://127.0.0.1:${port} (search ${searchId}); Ctrl-C to stop`);
    await new Promise((res) => dev.on("exit", res));
  }
  return summary.ok ? 0 : EXIT_FAIL;
}

function writeSummary(summary, path) {
  const text = JSON.stringify(summary, null, 2) + "\n";
  if (path) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return text;
}

const summary = { schema: SUMMARY_SCHEMA, ok: false, mode: null, aborted: null, ocr_mode: null, pipeline_version: null, bundle_sha256: null,
  search_id: null, products: [], controls: [], cache: null, ocr: null, staging: null, acquisition: null, limited_retry: null, ingest: null, d1: { persist: null, changed: null },
  api: { checks: [] }, cleanup: { errors: [], staging_dir_removed: null }, durations: {} };
let work = null;
let code = EXIT_FAIL;
let summaryPath = null;

/** Graceful stop of every child (SIGTERM lets the Python stage run its cleanup), SIGKILL after 5 s; then local temp removal. */
async function teardown() {
  await Promise.all([...live].map((p) => stopChild(p)));
  killAll();
  if (work) {
    try { rmSync(work, { recursive: true, force: true }); } catch (e) { summary.cleanup.errors.push(`work_dir_not_removed:${e?.code ?? "error"}`); }
  }
  if (existsSync(STAGING_DIR)) { // the Python stage removes it; this is the fallback (e.g. after SIGKILL)
    try { rmSync(STAGING_DIR, { recursive: true, force: true }); } catch (e) { summary.cleanup.errors.push(`staging_dir_not_removed:${e?.code ?? "error"}`); }
  }
  summary.cleanup.staging_dir_removed = !existsSync(STAGING_DIR);
  if (!summary.cleanup.staging_dir_removed && !summary.cleanup.errors.some((x) => x.startsWith("staging_dir"))) summary.cleanup.errors.push("staging_dir_not_removed");
  cleanWranglerTmp();
}
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    summary.aborted = { stage: "interrupted", reason: `${sig} received; children stopped, temp files removed` };
    summary.ok = false;
    await teardown();
    try { writeSummary(summary, summaryPath); } catch { /* best effort */ }
    process.exit(EXIT_SIGNAL);
  });
}
try {
  try { summaryPath = parseArgs(argv).summary; } catch { /* reported by main */ }
  work = mkdtempSync(join(tmpdir(), "vs-m30-"));
  code = await main(summary, work);
} catch (e) {
  const ab = e instanceof Abort ? e : new Abort(EXIT_FAIL, "internal", String(e?.message ?? e));
  summary.aborted = { stage: ab.stage, reason: ab.message.replace(/(?:\/[^\s/]+)+/g, "<path>").slice(0, 300) };
  summary.ok = false;
  code = ab.code;
} finally {
  if (!stopping) await teardown();
}
if (stopping) await new Promise(() => {}); // the signal handler exits
if (summary.cleanup.errors.length > 0) { // cleanup failure is visible and never a success
  summary.ok = false;
  if (code === 0) code = EXIT_CLEANUP; // precedence: any other failure code (1 failed check, 2, 3, 130) is kept
}
const text = writeSummary(summary, summaryPath);
if (!summaryPath) process.stdout.write(text);
else console.log(`summary: ok=${summary.ok}${summary.aborted ? ` aborted=${summary.aborted.stage}` : ""} products=${summary.products.length} -> ${showPath(summaryPath)}`);
process.exit(code);
