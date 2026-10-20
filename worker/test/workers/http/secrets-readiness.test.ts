// M6 closeout E: ADMIN_TOKEN and IP_HASH_SALT are scrubbed from every log/alert/error, and a missing salt blocks enabling scraping.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import type { LogRecord } from "../../../src/app/compose";
import type { Db } from "../../../src/db/core";
import { buildHttpDeps, type HttpAppDeps } from "../../../src/http/app-deps";
import { handleRequest } from "../../../src/http/index";
import type { Env } from "../../../src/index";
import { adminHarness, json } from "./admin-fixtures";
import { BASE, openPeriod, resetDb, rows, seedSearch, T0 } from "./http-fixtures";

// Short canaries with no secret-looking shape: only the explicit secret list (not the generic redaction patterns) can hide them.
const TOK = "tok-CANARY-42ab";
const SALT = "salt-CANARY-77";

beforeEach(async () => {
  await resetDb();
  await openPeriod();
});

function throwingDb(): Db {
  const boom = (): never => {
    throw new Error(`d1 exploded near ${TOK} / ${SALT}`);
  };
  return { prepare: boom, batch: async () => boom(), exec: async () => boom(), dump: async () => boom() } as unknown as Db;
}

function prodDeps(records: LogRecord[], db?: Db, overrides?: Partial<HttpAppDeps>): HttpAppDeps {
  const e = { ...(env as unknown as Record<string, unknown>), ADMIN_TOKEN: TOK, IP_HASH_SALT: SALT, ...(db === undefined ? {} : { DB: db }) };
  return buildHttpDeps(e as unknown as Env, overrides, { clock: { now: () => T0 as EpochMs }, sink: (r) => void records.push(r) });
}

function expectClean(...texts: string[]): void {
  for (const t of texts) {
    expect(t).not.toContain(TOK);
    expect(t).not.toContain(SALT);
  }
}

describe("secret scrubbing (app/compose rawSecrets: ADMIN_TOKEN, IP_HASH_SALT)", () => {
  it("log and alert string fields containing either secret are redacted", () => {
    const records: LogRecord[] = [];
    const deps = prodDeps(records);
    deps.logger.log("probe", { msg: `value ${TOK} and ${SALT} inside` });
    deps.alerts.alert({ code: "probe_alert", fields: { detail: `${SALT}|${TOK}` } });
    const out = JSON.stringify(records);
    expectClean(out);
    expect(out).toContain("[REDACTED]");
    expect(records).toHaveLength(2);
  });

  it("bad token, db failure, and an unexpected 500 never put a secret in a body, log or alert", async () => {
    const records: LogRecord[] = [];
    const bodies: string[] = [];
    const call = async (deps: HttpAppDeps, path: string, auth?: string) => {
      const headers = new Headers({ "CF-Connecting-IP": "203.0.113.9" });
      if (auth !== undefined) headers.set("Authorization", auth);
      const res = await handleRequest(new Request(`${BASE}${path}`, { headers }), deps);
      const text = await res.text();
      bodies.push(text);
      let h = "";
      res.headers.forEach((v, k) => (h += `${k}:${v}\n`));
      bodies.push(h);
      return res.status;
    };
    const ok = prodDeps(records);
    expect(await call(ok, "/api/admin/stats", `Bearer ${TOK}x`)).toBeGreaterThanOrEqual(401); // wrong token (contains the real one)
    expect(await call(ok, "/api/admin/stats", `Bearer wrong-${SALT}`)).toBeGreaterThanOrEqual(401);
    const broken = prodDeps(records, throwingDb());
    expect(await call(broken, "/api/searches/srch_aaaaaaaaaaaaaaaaaaaa")).toBeGreaterThanOrEqual(500);
    expect(await call(broken, "/api/admin/budget", `Bearer ${TOK}`)).toBeGreaterThanOrEqual(500);
    const five = prodDeps(records, undefined, { readRepo: { readPublicJob: () => Promise.reject(new Error(`boom ${TOK} ${SALT}`)) } as never });
    const sid = await seedSearch({ query: "boom", status: "queued", asOf: null });
    expect(await call(five, `/api/searches/${sid}`)).toBe(500);
    expectClean(JSON.stringify(records), ...bodies);
  });
});

describe("scraping readiness blockers", () => {
  it("without IP_HASH_SALT: ENABLING is refused (400, no write); disabling stays allowed and reports the blocker", async () => {
    const h = adminHarness({ ipHashSalt: null });
    const flag = () => rows<{ value: number }>("SELECT value FROM runtime_flags WHERE flag = 'scraping_enabled'");
    const before = await flag();
    const res = await h.admin("/api/admin/scraping", { body: { enabled: true } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { details: { problem: string }[] } }).error.details).toEqual([
      { field: "enabled", problem: "readiness_blocked:ip_hash_salt_missing" },
    ]);
    expect(await flag()).toEqual(before);
    const off = await json<{ enabled: boolean; effective: boolean; blockedBy: string[] }>(await h.admin("/api/admin/scraping", { body: { enabled: false } }));
    expect(off).toMatchObject({ enabled: false, effective: false });
    expect(off.blockedBy).toContain("ip_hash_salt_missing");
  });

  it("with a salt the readiness blocker disappears; live_transport_disabled remains", async () => {
    const h = adminHarness();
    const b = await json<{ effective: boolean; blockedBy: string[] }>(await h.admin("/api/admin/scraping", { body: { enabled: true } }));
    expect(b.blockedBy).not.toContain("ip_hash_salt_missing");
    expect(b.blockedBy).toContain("live_transport_disabled");
    expect(b.effective).toBe(false);
  });
});
