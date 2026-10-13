import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

// M12: the U9 queue drill must stay an isolated, zero-import Worker with no path to the app, D1, providers or secrets.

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
interface Cfg {
  name: string;
  main: string;
  queues: { producers: Array<{ binding: string; queue: string }>; consumers: Consumer[] };
}

const src = readFileSync("u9-drill/src/index.ts", "utf8");
const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
const templateText = readFileSync("u9-drill/wrangler.drill.example.jsonc", "utf8");
const tpl = parseJsonc(templateText) as unknown as Cfg;

describe("u9-drill/src/index.ts", () => {
  it("has no imports, requires or dynamic imports", () => {
    expect(code).not.toMatch(/^\s*import\s/m);
    expect(code).not.toMatch(/\bimport\s*\(/);
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/^\s*export\s+.*\sfrom\s/m);
  });
  it("makes no outbound calls and references no app, D1 or provider", () => {
    // the only `fetch(` allowed is the handler definition `async fetch(request`
    expect(code.replace("async fetch(request", "")).not.toMatch(/\bfetch\s*\(/);
    expect(code).not.toMatch(/XMLHttpRequest|WebSocket|connect\(|\.fetch\b/);
    expect(code.toLowerCase()).not.toMatch(/brightdata|bright_data|usda|openfoodfacts|fdc/);
    expect(code).not.toMatch(/env\.DB\b/);
    expect(code).not.toMatch(/SCRAPING/);
    expect(code).not.toMatch(/D1Database|KVNamespace|R2Bucket/);
  });
  it("sends exactly once via DRILL_QUEUE and never from the consumer", () => {
    expect(code.match(/\.send\(/g)?.length).toBe(1);
    expect(code.match(/DRILL_QUEUE\.send\(/g)?.length).toBe(1);
    expect(code).not.toMatch(/sendBatch/);
    const consumer = code.slice(code.indexOf("async queue("));
    expect(consumer).not.toMatch(/\.send\(/);
  });
  it("log lines carry no body or token fields", () => {
    const logs = code.split("\n").filter((l, i, a) => l.includes("console.log") || (a[i - 1] ?? "").includes("console.log"));
    expect(logs.length).toBeGreaterThan(0);
    const logBlocks = code.match(/console\.log\([\s\S]*?\);\n/g) ?? [];
    expect(logBlocks.length).toBe(2);
    for (const b of logBlocks) {
      expect(b).not.toMatch(/\bbody\s*:/i);
      expect(b).not.toMatch(/token/i);
      expect(b).not.toMatch(/message\.body\b(?!\.marker)/);
    }
  });
});

describe("u9-drill/wrangler.drill.example.jsonc", () => {
  it("has only the queue bindings, no other resources", () => {
    expect(Object.keys(tpl).sort()).toEqual(["compatibility_date", "main", "name", "queues"]);
    for (const k of ["d1_databases", "assets", "triggers", "routes", "vars", "services", "kv_namespaces", "r2_buckets", "secrets", "durable_objects", "ai", "browser"]) {
      expect(templateText).not.toContain(`"${k}"`);
    }
    expect(tpl.main).toBe("src/index.ts");
  });
  it("has exactly two -staging queues, 3 retries and a DLQ chain", () => {
    expect(tpl.queues.producers).toEqual([{ binding: "DRILL_QUEUE", queue: "vs-u9-drill-staging" }]);
    const [primary, dlq, ...rest] = tpl.queues.consumers;
    expect(rest).toEqual([]);
    expect(primary!.queue).toBe("vs-u9-drill-staging");
    expect(primary!.max_retries).toBe(3);
    expect(primary!.max_batch_size).toBe(1);
    expect(primary!.dead_letter_queue).toBe("vs-u9-drill-dlq-staging");
    expect(dlq!.queue).toBe(primary!.dead_letter_queue);
    expect(dlq!.max_retries).toBe(0);
    expect(dlq!.dead_letter_queue).toBeUndefined();
    const names = new Set([primary!.queue, dlq!.queue]);
    expect(names.size).toBe(2);
    for (const n of names) expect(n).toMatch(/-staging$/);
  });
  it("shares no worker or queue name with the main configs", () => {
    const mine = new Set([tpl.name, ...tpl.queues.consumers.map((c) => c.queue)]);
    for (const f of ["wrangler.jsonc", "wrangler.staging.example.jsonc"]) {
      const c = parseJsonc(readFileSync(f, "utf8")) as unknown as Cfg;
      const theirs = [c.name, ...c.queues.producers.map((p) => p.queue), ...c.queues.consumers.flatMap((q) => [q.queue, ...(q.dead_letter_queue ? [q.dead_letter_queue] : [])])];
      for (const n of theirs) expect(mine.has(n), `${n} collides (${f})`).toBe(false);
    }
  });
});

describe("repo scripts", () => {
  it("never reference the drill template with a deploy/publish command", () => {
    const files = ["package.json", "../package.json"];
    for (const n of readdirSync("scripts")) files.push(`scripts/${n}`);
    for (const f of files) {
      const t = readFileSync(f, "utf8");
      for (const line of t.split("\n")) {
        if (/wrangler\.drill|u9-drill/.test(line)) {
          expect(line, `${f} references the drill`).not.toMatch(/deploy|publish|--remote|queues\s+create|secret/);
        }
      }
    }
  });
});
