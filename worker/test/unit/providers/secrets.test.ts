import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { readProviderConfig } from "../../../src/providers/config";
import { createHttpClient } from "../../../src/providers/http";
import { createDenyHttpClient, createDenyRecorder } from "../../../src/providers/net-guard";
import type { FetchLike } from "../../../src/providers/http-types";

const SENTINEL = "SENTINEL_KEY_9f8e7d6c5b4a";
const NEVER = { aborted: false } as never;

describe("secrets never leak", () => {
  it("not in errors, logs, config JSON, thrown messages or deny attempts", async () => {
    const cfg = readProviderConfig({ SCRAPING_ENABLED: "true", FDC_API_KEY: SENTINEL, BRIGHT_DATA_API_KEY: SENTINEL });
    const key = cfg.fdcApiKey?.reveal() ?? "";
    const outputs: string[] = [JSON.stringify(cfg), String(cfg.fdcApiKey), `${cfg.brightDataApiKey}`];
    const logs: unknown[] = [];
    const logger = { log: (e: string, f: unknown) => logs.push([e, f]) };
    const headers = { authorization: `Bearer ${key}` };
    const url = `https://api.example.com/p?api_key=${key}`;
    const failing: FetchLike[] = [
      async () => { throw new Error(`${url} ${key}`); },
      async () => ({ status: 500, headers: { get: () => null }, text: async () => key }),
      async () => ({ status: 429, headers: { get: (n) => (n === "retry-after" ? "7" : null) }, text: async () => key }),
      async () => ({ status: 200, headers: { get: () => null }, text: async () => key.repeat(1000) }),
      (_u, init) => new Promise((_r, rej) => (init.signal as unknown as { addEventListener(t: string, f: () => void): void }).addEventListener("abort", () => rej(new Error(key)))),
    ];
    for (const f of failing) {
      const r = await createHttpClient({ allowedHosts: ["api.example.com"], fetch: f, logger }).request({ method: "POST", url, headers, body: key, timeoutMs: 10, maxResponseBytes: 2000 }, NEVER);
      outputs.push(JSON.stringify(r));
    }
    const bad = await createHttpClient({ allowedHosts: ["api.example.com"], fetch: failing[0] as FetchLike, logger }).request({ method: "GET", url: `http://x/${key}`, timeoutMs: 1, maxResponseBytes: 1 }, NEVER);
    outputs.push(JSON.stringify(bad));
    const rec = createDenyRecorder();
    outputs.push(JSON.stringify(await createDenyHttpClient(rec).request({ method: "POST", url, headers, body: key, timeoutMs: 1, maxResponseBytes: 1 }, NEVER)));
    outputs.push(JSON.stringify(rec.attempts), JSON.stringify(logs));
    try { readProviderConfig({ FDC_API_KEY: "DEMO_KEY" }); } catch (e) { outputs.push(String((e as Error).message), String((e as Error).stack)); }
    for (const o of outputs) expect(o).not.toContain(SENTINEL);
    expect(JSON.stringify(logs).length).toBeGreaterThan(10);
  });
});

// Resolve worker/ from this file's location (not cwd): <worker>/test/unit/providers/secrets.test.ts
const here = decodeURIComponent((import.meta as unknown as { url: string }).url.replace(/^file:\/\//, ""));
const WORKER = here.split("/").slice(0, -4).join("/");

function listFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const p = `${dir}/${name}`;
    if (exts.some((e) => name.endsWith(e))) { out.push(p); continue; }
    let children: string[] | null = null;
    try { children = readdirSync(p); } catch { children = null; }
    if (children) out.push(...listFiles(p, exts));
  }
  return out;
}

const PLACEHOLDER = /SENTINEL|DO[-_]NOT[-_]LEAK|REDACTED|EXAMPLE|FAKE|DUMMY|PLACEHOLDER|NOT_A_REAL/i;

describe("repo scan of worker/src/providers", () => {
  const files = listFiles(`${WORKER}/src/providers`, [".ts"]);
  const code = (p: string): string => readFileSync(p, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  it("finds the provider files", () => {
    expect(files.length).toBeGreaterThanOrEqual(4);
    expect(files.some((f) => f.endsWith("/http.ts"))).toBe(true);
  });
  it("no DEMO_KEY outside the config guard, no process.env, no global fetch access, no bare fetch calls outside http.ts", () => {
    for (const p of files) {
      const c = code(p);
      if (!p.endsWith("/providers/config.ts")) expect(c, p).not.toMatch(/DEMO_KEY/);
      expect(c, p).not.toMatch(/process\.env/);
      expect(c, p).not.toMatch(/globalThis\s*(\.|\?\.|\[\s*["'`])\s*fetch/);
      expect(c, p).not.toMatch(/\b(self|window|global)\s*(\.|\?\.|\[\s*["'`])\s*fetch/);
      expect(c, p).not.toMatch(/\{[^}]*\bfetch\b[^}]*\}\s*=\s*(globalThis|self|global)\b/);
      expect(c, p).not.toMatch(/\bimport\s*\(\s*["'](node:)?(https?|net|tls|http2|dgram|undici)["']/);
      expect(c, p).not.toMatch(/\bimport\s*\(\s*["']cloudflare:sockets["']/);
      expect(c, p).not.toMatch(/from\s+["'](node:)?(https?|net|tls|http2|dgram|undici)["']/);
      expect(c, p).not.toMatch(/["']cloudflare:sockets["']/);
      expect(c, p).not.toMatch(/\b(WebSocket|EventSource|XMLHttpRequest)\b/);
      expect(c, p).not.toMatch(/\bsendBeacon\b/);
      if (!p.endsWith("/providers/http.ts")) expect(c, p).not.toMatch(/(^|[^.\w])fetch\s*\(/m);
      expect(c, p).not.toMatch(/\.env\b/);
    }
  });
  it("no key-looking literals in providers", () => {
    for (const p of files) {
      for (const m of code(p).matchAll(/["'`]([A-Za-z0-9_-]{40,})["'`]/g)) expect(m[1], p).toMatch(PLACEHOLDER);
    }
  });
});

describe("repo scan of test/fixtures", () => {
  const files = listFiles(`${WORKER}/test/fixtures`, [".json", ".ts"]);
  it("finds fixtures", () => { expect(files.length).toBeGreaterThan(0); });
  it("contains no credentials", () => {
    for (const p of files) {
      const c = readFileSync(p, "utf8");
      expect(c, p).not.toMatch(/DEMO_KEY/);
      for (const m of c.matchAll(/Bearer\s+([A-Za-z0-9._~+/=-]+)/g)) expect(m[1], p).toMatch(PLACEHOLDER);
      for (const m of c.matchAll(/api[_-]?key=([^&\s"']+)/gi)) expect(m[1], p).toMatch(PLACEHOLDER);
      for (const m of c.matchAll(/x-api-key["']?\s*[:=]\s*["']?([^\s"',}]+)/gi)) expect(m[1], p).toMatch(PLACEHOLDER);
      for (const m of c.matchAll(/["']([A-Za-z0-9_-]{40,})["']/g)) {
        const v = m[1] as string;
        // low-entropy filler (e.g. a repeated character used to test size caps) is not key-shaped
        if (new Set(v).size >= 10) expect(v, p).toMatch(PLACEHOLDER);
      }
    }
  });
});

describe("inline test data under test/unit/providers", () => {
  it("has no key-shaped literals", () => {
    for (const p of listFiles(`${WORKER}/test/unit/providers`, [".ts"])) {
      if (p.endsWith("/secrets.test.ts")) continue; // holds the scanner patterns and the documented sentinel
      const c = readFileSync(p, "utf8");
      for (const m of c.matchAll(/["'`]([A-Za-z0-9_-]{32,})["'`]/g)) {
        const v = m[1] as string;
        if (new Set(v).size >= 10) expect(v, p).toMatch(PLACEHOLDER);
      }
    }
  });
});
