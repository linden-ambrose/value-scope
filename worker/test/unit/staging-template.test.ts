import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// M9: the staging template must stay a safe, isolated, placeholder-only mirror of wrangler.jsonc.

function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

interface Consumer { queue: string; max_batch_size?: number; max_retries?: number; dead_letter_queue?: string }
interface Producer { binding: string; queue: string }
interface Cfg {
  name: string;
  main: string;
  d1_databases: Array<{ binding: string; database_name: string; database_id: string; migrations_dir: string }>;
  queues: { producers: Producer[]; consumers: Consumer[] };
  triggers: { crons: string[] };
  vars: Record<string, unknown>;
  assets: unknown;
}

const base = parseJsonc(readFileSync("wrangler.jsonc", "utf8")) as unknown as Cfg;
const stagingText = readFileSync("wrangler.staging.example.jsonc", "utf8");
const staging = parseJsonc(stagingText) as unknown as Cfg;

function allKeys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allKeys(x, out);
    }
  }
  return out;
}

describe("wrangler.staging.example.jsonc", () => {
  it("shares no resource name with the base config", () => {
    expect(staging.name).toBe("valuescope-staging");
    expect(staging.name).not.toBe(base.name);
    expect(staging.d1_databases[0]!.database_name).toBe("valuescope-staging");
    expect(staging.d1_databases[0]!.database_name).not.toBe(base.d1_databases[0]!.database_name);
    const names = (c: Cfg) => [
      ...c.queues.producers.map((p) => p.queue),
      ...c.queues.consumers.map((q) => q.queue),
      ...c.queues.consumers.flatMap((q) => (q.dead_letter_queue ? [q.dead_letter_queue] : [])),
    ];
    const baseNames = new Set(names(base));
    for (const n of names(staging)) {
      expect(baseNames.has(n), `${n} collides with base`).toBe(false);
      expect(n).toMatch(/-staging$/);
    }
  });

  it("keeps the D1 id a placeholder, never a UUID, and the same binding/migrations dir", () => {
    const d = staging.d1_databases[0]!;
    expect(staging.d1_databases).toHaveLength(1);
    expect(d.database_id).toBe("REPLACE_WITH_STAGING_D1_ID_AFTER_APPROVAL");
    expect(d.database_id).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(d.binding).toBe("DB");
    expect(d.migrations_dir).toBe("migrations");
  });

  it("has no secret-like keys, no routes, no workers_dev, no account_id, no PRUNE_APPLY", () => {
    for (const k of allKeys(staging)) expect(k, k).not.toMatch(/token|secret|key|salt|password|api[_-]?key/i);
    for (const k of ["routes", "route", "workers_dev", "zone_id", "account_id", "preview_urls", "env", "services", "secrets"]) {
      expect(staging).not.toHaveProperty(k);
    }
    expect(staging.vars).toEqual({ SCRAPING_ENABLED: "false" });
    expect(stagingText.replace(/\/\/.*$/gm, "")).not.toContain("PRUNE_APPLY");
  });

  it("mirrors the base queue/DLQ pairing, retry settings, producers, crons, main and assets", () => {
    const suffix = (n: string) => n.replace(/-staging$/, "");
    expect(staging.queues.producers.map((p) => [p.binding, suffix(p.queue)])).toEqual(
      base.queues.producers.map((p) => [p.binding, p.queue]),
    );
    const norm = (c: Consumer, strip: boolean) => ({
      queue: strip ? suffix(c.queue) : c.queue,
      max_batch_size: c.max_batch_size,
      max_retries: c.max_retries,
      dead_letter_queue: c.dead_letter_queue === undefined ? undefined : strip ? suffix(c.dead_letter_queue) : c.dead_letter_queue,
    });
    // DLQ names place the suffix last: vs-search-dlq-staging mirrors vs-search-dlq.
    expect(staging.queues.consumers.map((c) => norm(c, true))).toEqual(base.queues.consumers.map((c) => norm(c, false)));
    expect(staging.triggers.crons).toEqual(base.triggers.crons);
    expect(staging.main).toBe(base.main);
    expect(staging.assets).toEqual(base.assets);
  });
});

describe("docs/staging-validation.md never makes deployment executable outside the PROPOSED section", () => {
  const doc = readFileSync("../docs/staging-validation.md", "utf8");
  const lines = doc.split("\n");

  it("has a PROPOSED section and every deploy/remote-create command line sits inside it", () => {
    const start = lines.findIndex((l) => /^## C\. PROPOSED/.test(l));
    const end = lines.findIndex((l, i) => i > start && /^## D\./.test(l));
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    // `wrangler dev --remote` as a COMMAND (line starts with it) is never allowed anywhere; prose may mention it as rejected.
    for (const l of lines) expect(l.trim(), l).not.toMatch(/^(\$\s*)?(npx\s+)?wrangler\s+dev\b.*--remote/);
    const risky = /wrangler\s+(login|deploy|versions\s+deploy|d1\s+(create|execute|migrations\s+apply|time-travel\s+restore|delete)|queues\s+(create|delete)|secret|rollback|delete)/;
    lines.forEach((l, i) => {
      // approval-table rows (section E only) DESCRIBE proposed operations; they are not runnable command lines
      const eStart = lines.findIndex((x) => /^## E\./.test(x));
      const fStart = lines.findIndex((x, j) => j > eStart && /^## F\./.test(x));
      if (/^\s*\|/.test(l) && i > eStart && i < fStart) return;
      if (risky.test(l)) {
        // d1 migrations apply is allowed outside only with --local
        if (/migrations\s+apply/.test(l) && /--local/.test(l)) return;
        // `wrangler deploy --dry-run` uploads nothing (local bundle check) and is allowed anywhere
        if (/wrangler\s+deploy/.test(l) && /--dry-run/.test(l) && !/(&&|;|\|\|)/.test(l)) return;
        expect(i > start && i < end, `line ${i + 1} outside PROPOSED: ${l.trim()}`).toBe(true);
      }
    });
    expect(doc).toContain("PROPOSED, NOT EXECUTED");
  });

  it("no repo script or test passes the staging template to wrangler", () => {
    const smoke = readFileSync("scripts/local-smoke.mjs", "utf8");
    expect(smoke).not.toContain("wrangler.staging");
    expect(smoke).not.toMatch(/--config|\s-c\s/);
    expect(readFileSync("package.json", "utf8")).not.toContain("wrangler.staging");
    expect(readFileSync("../package.json", "utf8")).not.toContain("wrangler.staging");
  });
});
