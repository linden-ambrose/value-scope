// M6 HTTP dependency bag. Handlers read NOTHING from env: every value below is resolved once by buildHttpDeps (production)
// or constructed directly by tests with fakes. No provider object is part of this bag (F1 at the API boundary: the public
// handlers have no way to reach a SearchProvider / NutritionProvider; only `providerId` is carried for ledger reads).
import { contactTransportFrom, type ContactSender } from "./contact";
import type { EpochMs } from "@valuescope/contracts";
import { buildAppDeps, LIVE_TRANSPORT_WIRED, type AppInjected } from "../app/compose";
import type { AlertSink, QueueProducer, SearchConsumerDeps } from "../app/types";
import type { Clock, Db } from "../db/core";
import type { LedgerCtx } from "../db/ledger";
import { createReadRepo } from "../db/read";
import { DEFAULT_BUDGET_CONFIG, DEFAULT_JOB_DEADLINE_MIN, type BudgetPolicyConfig } from "../domain/budget";
import { DEFAULT_FRESHNESS_POLICY } from "../domain/freshness";
import type { SearchProviderId } from "../internal/enums";
import type { FreshnessPolicy } from "../internal/freshness";
import type { ProviderSignal } from "../internal/providers";
import type { SearchAdvanceMessage } from "../internal/queue";
import type { ProviderLogger } from "../providers/http-types";
import type { Env } from "../index";
import type { PublicMapper, ReadRepo } from "./contracts";
import { createPublicMapper } from "./map";

/** HealthResponse.version. */
export const WORKER_VERSION = "m6";
/** DAILY_IP_SEARCH_LIMIT default (queue-lifecycle.md section 9): job creations per client per UTC day. */
export const DEFAULT_DAILY_CLIENT_LIMIT = 10;

export interface HttpIds {
  requestId(): string;
  /** `srch_` + 20 url-safe characters. */
  searchId(): string;
  /** `job_` + 20 url-safe characters. */
  jobId(): string;
  messageId(): string;
  traceId(): string;
}

/** recent_queries facts for one query key (curated flag, demand since the last scrape). */
export interface QueryStats {
  readonly curated: boolean;
  readonly requestsSinceScrape: number;
}

export interface HttpAppDeps {
  /** Optional CONTACT_EMAIL send binding (M36); undefined => the contact form reports unavailable. */
  readonly contact?: ContactSender | undefined;
  readonly db: Db;
  readonly clock: Clock;
  readonly ids: HttpIds;
  readonly searchProducer: QueueProducer<SearchAdvanceMessage>;
  readonly ledgerCtx: LedgerCtx;
  readonly providerId: SearchProviderId;
  /** Exact-string SCRAPING_ENABLED gate, already evaluated by the validated config reader (null config => false). */
  readonly scrapingConfigEnabled: boolean;
  readonly freshness: FreshnessPolicy;
  readonly budget: BudgetPolicyConfig;
  readonly readRepo: ReadRepo;
  readonly mapper: PublicMapper;
  readonly version: string;
  /** Admin bearer secret; null when unset (admin routes then answer 404). */
  readonly adminToken: string | null;
  /** IP_HASH_SALT (architecture.md section 11): HMAC key of the client counters; null => unsalted SHA-256 buckets + alert
   *  `ip_hash_salt_missing` (client-key.ts clientBucket); only a request without a client address uses `unknown`. */
  readonly ipHashSalt: string | null;
  readonly logger: ProviderLogger;
  readonly alerts: AlertSink;
  readonly dailyClientLimit: number;
  readonly jobDeadlineMs: number;
  /**
   * recent_queries facts by query key (production: db/read.ts queryStats, one PK read). A null or a thrown read fails
   * closed in the handlers (not curated, zero demand => a stale list is served instead of refreshed).
   */
  queryStats(queryKey: string): Promise<QueryStats | null>;
  /**
   * The validated ProviderConfig (app.config) or null. Only ever passed to stages/gate evaluateLiveGate /
   * evaluateEffectiveSwitch (the admin scraping response reports the EFFECTIVE state); never used to build a transport.
   */
  readonly providerConfig: unknown;
  /** app/compose.ts LIVE_TRANSPORT_WIRED (false in M6): reported as `live_transport_disabled`; no admin route can change it. */
  readonly liveTransportWired: boolean;
  /**
   * Admin late-ingest dependencies (production: app.searchDeps(signal), whose provider sits on the DENY transport while the
   * live transport is unwired). Called ONLY by the bearer-authenticated late-ingest route; tests inject a fake provider.
   */
  lateIngestDeps(signal: ProviderSignal): SearchConsumerDeps;
}

// Sortable url-safe alphabet (ASCII order) so that the time prefix of an id sorts by creation time.
const ALPHABET = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";

/** prefix + 8 time characters (48-bit ms) + 12 random characters = 20 url-safe characters. */
export function newSortableId(prefix: string, nowMs: number): string {
  let t = Math.max(0, Math.floor(nowMs));
  const time: string[] = [];
  for (let i = 0; i < 8; i++) {
    time.unshift(ALPHABET[t % 64] as string);
    t = Math.floor(t / 64);
  }
  const rnd = new Uint8Array(12);
  crypto.getRandomValues(rnd);
  let r = "";
  for (const b of rnd) r += ALPHABET[b & 63];
  return `${prefix}${time.join("")}${r}`;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Production factory: built on buildAppDeps(env) (no injected seams: no live transport, no provider reachable from the
 * handlers). `overrides` and `injected` (clock / log sink only: the live transport stays unwired) exist for tests of the
 * factory itself; production callers pass nothing.
 */
export function buildHttpDeps(env: Env, overrides?: Partial<HttpAppDeps>, injected?: Pick<AppInjected, "clock" | "sink">): HttpAppDeps {
  const app = buildAppDeps(env, injected === undefined ? undefined : { ...(injected.clock === undefined ? {} : { clock: injected.clock }), ...(injected.sink === undefined ? {} : { sink: injected.sink }) });
  const clock = app.clock;
  const ids: HttpIds = {
    requestId: () => crypto.randomUUID(),
    searchId: () => newSortableId("srch_", Number(clock.now() as EpochMs)),
    jobId: () => newSortableId("job_", Number(clock.now() as EpochMs)),
    messageId: () => app.ids.messageId(),
    traceId: () => app.ids.traceId(),
  };
  const e = env as unknown as Readonly<Record<string, unknown>>;
  const readRepo = createReadRepo(app.db, app.searchProvider.id, clock);
  const base: HttpAppDeps = {
    db: app.db,
    clock,
    ids,
    searchProducer: app.searchProducer,
    ledgerCtx: app.ledgerCtx,
    providerId: app.searchProvider.id,
    scrapingConfigEnabled: app.config !== null && app.config.scrapingEnabled === true,
    freshness: DEFAULT_FRESHNESS_POLICY,
    budget: DEFAULT_BUDGET_CONFIG,
    readRepo,
    mapper: createPublicMapper(),
    version: WORKER_VERSION,
    adminToken: nonEmpty(e["ADMIN_TOKEN"]),
    ipHashSalt: nonEmpty(e["IP_HASH_SALT"]),
    logger: app.logger,
    alerts: app.alerts,
    dailyClientLimit: DEFAULT_DAILY_CLIENT_LIMIT,
    jobDeadlineMs: DEFAULT_JOB_DEADLINE_MIN * 60_000,
    queryStats: (k) => readRepo.queryStats(k),
    providerConfig: app.config,
    contact: contactTransportFrom(e["CONTACT_EMAIL"], e["CONTACT_TO_ADDRESS"]),
    liveTransportWired: LIVE_TRANSPORT_WIRED,
    lateIngestDeps: (signal) => app.searchDeps(signal),
  };
  return overrides === undefined ? base : { ...base, ...overrides };
}
