import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Deployment-readiness assertions over wrangler.jsonc (complements wrangler-assets-config.test.ts, which owns the
// assets block and the no-routes/secrets check; neither is repeated here beyond a workers_dev/routes sanity check).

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

const cfg = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
const queues = cfg.queues as { producers: Producer[]; consumers: Consumer[] };
const crons = (cfg.triggers as { crons: string[] }).crons;

describe("wrangler.jsonc deployment readiness", () => {
  it("has a compatibility_date", () => {
    expect(cfg.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("uses exactly the three expected crons and stays within the 5-trigger Free limit", () => {
    expect(crons.length).toBeLessThanOrEqual(5);
    expect([...crons].sort()).toEqual(["*/5 * * * *", "0 * * * *", "0 3 * * *"].sort());
    expect(new Set(crons).size).toBe(crons.length);
  });

  it("pairs every retrying consumer with a DLQ (or makes it a DLQ) and keeps queue names consistent", () => {
    const consumers = queues.consumers;
    const names = new Set(consumers.map((c) => c.queue));
    expect(names.size).toBe(consumers.length);
    const dlqTargets = new Set(consumers.flatMap((c) => (c.dead_letter_queue === undefined ? [] : [c.dead_letter_queue])));
    for (const c of consumers) {
      if (c.max_retries === undefined) continue;
      expect(c.dead_letter_queue !== undefined || dlqTargets.has(c.queue), `${c.queue} has neither a DLQ nor is a DLQ`).toBe(true);
    }
    // every DLQ target is itself consumed, and no DLQ chains to another DLQ
    for (const t of dlqTargets) {
      expect(names.has(t), `${t} is not consumed`).toBe(true);
      expect(consumers.find((c) => c.queue === t)?.dead_letter_queue).toBeUndefined();
    }
    // a consumer never dead-letters to itself
    for (const c of consumers) expect(c.dead_letter_queue).not.toBe(c.queue);
    // producers target consumed queues, and every non-DLQ consumed queue has a producer
    const producerQueues = new Set(queues.producers.map((p) => p.queue));
    for (const p of queues.producers) expect(names.has(p.queue), `${p.binding} -> ${p.queue} has no consumer`).toBe(true);
    for (const c of consumers) {
      if (!dlqTargets.has(c.queue)) expect(producerQueues.has(c.queue), `${c.queue} has no producer`).toBe(true);
    }
    expect(queues.producers.map((p) => p.binding).sort()).toEqual(["NUTRITION_QUEUE", "SEARCH_QUEUE"]);
    expect([...names].sort()).toEqual(["vs-nutrition", "vs-nutrition-dlq", "vs-search", "vs-search-dlq"]);
  });

  it("has exactly one non-secret var, SCRAPING_ENABLED === \"false\", and no secret-looking keys", () => {
    const vars = cfg.vars as Record<string, unknown>;
    expect(Object.keys(vars)).toEqual(["SCRAPING_ENABLED"]);
    expect(vars.SCRAPING_ENABLED).toBe("false");
    for (const k of Object.keys(vars)) expect(k).not.toMatch(/token|secret|key|salt|password/i);
    // PRUNE_APPLY must not be switched on through config
    expect(vars).not.toHaveProperty("PRUNE_APPLY");
  });

  it("declares no routes or workers_dev override (single Worker, platform defaults)", () => {
    for (const k of ["routes", "route", "workers_dev", "zone_id", "preview_urls"]) expect(cfg).not.toHaveProperty(k);
  });

  it("binds D1 as DB with the local placeholder id and the migrations directory", () => {
    const dbs = cfg.d1_databases as Array<Record<string, unknown>>;
    expect(dbs).toHaveLength(1);
    expect(dbs[0]!.binding).toBe("DB");
    expect(dbs[0]!.database_id).toBe("00000000-0000-0000-0000-000000000000");
    expect(dbs[0]!.migrations_dir).toBe("migrations");
  });

  it("has exactly the five migration files, in order (M29 adds 0004_label_evidence, M31 0005_label_source_key, local only)", () => {
    const files = readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort();
    expect(files).toEqual(["0001_init.sql", "0002_job_failure_provider_disabled.sql", "0003_nutrition_nutrients.sql", "0004_label_evidence.sql", "0005_label_source_key.sql"]);
  });
});

describe("docs/deployment-readiness.md stays in step with wrangler.jsonc", () => {
  const doc = readFileSync("../docs/deployment-readiness.md", "utf8");

  it("mentions every cron expression", () => {
    for (const c of crons) expect(doc, `cron ${c}`).toContain(c);
  });

  it("mentions every queue name (consumers, producers, DLQs)", () => {
    const all = new Set<string>();
    for (const c of queues.consumers) {
      all.add(c.queue);
      if (c.dead_letter_queue !== undefined) all.add(c.dead_letter_queue);
    }
    for (const p of queues.producers) all.add(p.queue);
    expect(all.size).toBeGreaterThanOrEqual(4);
    for (const q of all) expect(doc, `queue ${q}`).toContain(q);
  });

  it("states the migration order and that nothing is live", () => {
    expect(doc).toContain("0001_init.sql");
    expect(doc).toContain("0002_job_failure_provider_disabled.sql");
    expect(doc).toContain("LIVE_TRANSPORT_WIRED");
    expect(doc).toContain("does not prove edge behaviour");
  });
});
