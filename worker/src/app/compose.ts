// Production composition root (M5 task C). The ONLY module that turns the Worker `env` into dependencies: it builds the
// validated ProviderConfig, the HTTP transports (through selectHttpClient only), the provider adapters, the clock, id
// generators, the redacting logger and the bounded AlertSink. Handlers never read env, construct providers or touch fetch.
//
// Live transport: NOT WIRED in M5. While LIVE_TRANSPORT_WIRED is false no live FetchLike exists in this build, so every
// provider request (start, poll, download, USDA, OFF) goes to the deny client whatever SCRAPING_ENABLED or the secrets say
// (provider-budget.md 12.1: every UNVERIFIED launch row blocks live scraping; section 10 / F1 option B: config-off is a hard
// stop for ALL provider traffic). Enabling live traffic is a reviewed code change here (flip the constant AND add the
// FetchLike adapter), gated on G-LIVE-SCRAPE; never an env or config change.
import type { CurrencyCode, EpochMs, NutritionId, ProductId } from "@valuescope/contracts";
import type { Alert, AlertSink, NutritionConsumerDeps, QueueProducer, SearchConsumerDeps } from "./types";
import type { Clock, Db } from "../db/core";
import type { LedgerCtx } from "../db/ledger";
import { readNutritionFacts, type MaterialiseContext } from "../db/nutrition";
import { DEFAULT_FRESHNESS_POLICY } from "../domain/freshness";
import { markSearchCompleted } from "../db/search";
import type { NutritionProvider, ProviderSignal, SearchProvider } from "../internal/providers";
import type { NutritionLookupMessage, SearchAdvanceMessage } from "../internal/queue";
import { readProviderConfig, type ProviderConfig } from "../providers/config";
import { redactSecrets } from "../providers/http";
import type { FetchLike, HttpClient, ProviderLogger } from "../providers/http-types";
import { createDenyRecorder, selectHttpClient, type DenyRecorder } from "../providers/net-guard";
import { createListingProvider, createOffProvider, createUsdaProvider, type ListingNutritionReader } from "../providers/nutrition";
import { createBrightDataProvider } from "../providers/search";
import { DEFAULT_RANKING_VERSION, type NutritionConsumerInput } from "../queue/nutrition-consumer";
import type { SweepDeps, SweepIds } from "../scheduled/sweeper";
import type { Env } from "../index";

/**
 * provider-budget.md 12.1 (launch matrix: live scraping BLOCKED) and section 10 (F1 option B). Flipping this is a reviewed
 * code change after G-LIVE-SCRAPE; while false the deployed Worker cannot enable live provider traffic.
 */
export const LIVE_TRANSPORT_WIRED = false as const;

export const BRIGHTDATA_HOSTS: readonly string[] = ["api.brightdata.com"];
export const USDA_HOSTS: readonly string[] = ["api.nal.usda.gov"];
export const OFF_HOSTS: readonly string[] = ["world.openfoodfacts.org"];
/** OFF requires an identifying User-Agent. NEEDS (user): a real contact before G-LIVE-SCRAPE; not a secret. */
export const OFF_USER_AGENT = "ValueScope/0.1 (contact pending)";
/** wrangler.jsonc consumer max_retries + 1 (the first delivery). */
export const SEARCH_MAX_DELIVERIES = 81;
export const NUTRITION_MAX_DELIVERIES = 21;
/**
 * The nutrition consumer counts only its own statements; the listing reader (<= 1 read per product, <= 5 per message) runs
 * on the raw Db, so the consumer plans against 40 to keep the delivery at <= 45 counted + 5 listing reads.
 */
export const NUTRITION_STATEMENT_LIMIT_WITH_LISTING = 40;
export const MAX_ALERTS_PER_INVOCATION = 50;
export const MAX_LOGS_PER_INVOCATION = 200;
const MAX_FIELDS = 24;
const MAX_STRING = 200;

export type Scalar = string | number | boolean | null;
export interface LogRecord {
  readonly kind: "log" | "alert";
  readonly event: string;
  readonly fields: Readonly<Record<string, Scalar>>;
}
export type LogSink = (r: LogRecord) => void;

/** Test-only seams. Production entrypoints call buildAppDeps(env) with NO second argument. */
export interface AppInjected {
  /** Ignored while LIVE_TRANSPORT_WIRED is false (and there is no live FetchLike to use anyway). */
  readonly liveTransportEnabled?: boolean;
  readonly clock?: Clock;
  readonly sink?: LogSink;
  readonly ids?: SweepIds;
  readonly recorder?: DenyRecorder;
}

export interface AppDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly logger: ProviderLogger;
  readonly alerts: AlertSink;
  readonly ids: SweepIds;
  /** The validated config, or null when it could not be built (transport denied, alerted). */
  readonly config: ProviderConfig | null;
  /** True only when a live HTTP client was selected (never in M5). */
  readonly liveTransport: boolean;
  readonly recorder: DenyRecorder;
  readonly searchProvider: SearchProvider;
  readonly nutritionProviders: readonly NutritionProvider[];
  readonly ledgerCtx: LedgerCtx;
  /** Built once; shared by the nutrition consumer and the sweeper's nutrition-deadline step. */
  readonly materialise: MaterialiseContext;
  readonly searchProducer: QueueProducer<SearchAdvanceMessage>;
  readonly nutritionProducer: QueueProducer<NutritionLookupMessage>;
  /** True only when env.PRUNE_APPLY is exactly the string "true"; otherwise the daily prune is a dry run. */
  readonly pruneApply: boolean;
  searchDeps(signal: ProviderSignal): SearchConsumerDeps;
  nutritionDeps(signal: ProviderSignal): NutritionConsumerInput;
  sweepDeps(): SweepDeps;
}

const productionSink: LogSink = (r) => {
  // The ONLY console use in worker/src: one JSON line per record, fields already sanitised.
  console.log(JSON.stringify(r));
};

const EVENT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const KEY_RE = /^[A-Za-z0-9_]{1,40}$/;

function makeScrubber(secretValues: readonly string[]): (s: string) => string {
  const known = secretValues.filter((v) => v.length >= 4);
  return (s) => {
    let out = s;
    for (const v of known) out = out.split(v).join("[REDACTED]");
    // eslint-disable-next-line no-control-regex
    return redactSecrets(out.replace(/[\u0000-\u001f\u007f]/g, " ")).slice(0, MAX_STRING);
  };
}

function sanitizeFields(fields: unknown, scrub: (s: string) => string): Record<string, Scalar> {
  const out: Record<string, Scalar> = {};
  if (typeof fields !== "object" || fields === null) return out;
  let n = 0;
  for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
    if (n >= MAX_FIELDS) break;
    if (!KEY_RE.test(k)) continue;
    n += 1;
    if (typeof v === "string") out[k] = scrub(v);
    else if (typeof v === "number") out[k] = Number.isFinite(v) ? v : null;
    else if (typeof v === "boolean" || v === null) out[k] = v;
    else out[k] = null; // objects, secrets, functions: never serialised
  }
  return out;
}

function safeEvent(e: unknown): string {
  return typeof e === "string" && EVENT_RE.test(e) ? e : "invalid_event";
}

function rawSecrets(env: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  // Every secret env value the Worker reads (provider keys, the admin bearer token, the client-counter HMAC salt): each
  // is replaced by [REDACTED] in every log/alert string field, whatever its length or charset (>= 4 characters).
  for (const k of ["BRIGHT_DATA_API_KEY", "FDC_API_KEY", "ADMIN_TOKEN", "IP_HASH_SALT"]) {
    const v = env[k];
    if (typeof v === "string" && v !== "") {
      out.push(v);
      if (v.trim() !== v && v.trim() !== "") out.push(v.trim());
    }
  }
  return out;
}

function producer<T>(q: Queue | undefined): QueueProducer<T> {
  return {
    async send(body: T): Promise<void> {
      if (q === undefined || typeof q.send !== "function") throw new Error("queue_binding_missing");
      await q.send(body);
    },
  };
}

/** Builds every dependency of one invocation. Never throws on config problems (deny + alert). */
/** The one wall clock (the source scan allows Date.now only here); also used by the dependency-free website-first handler. */
export const SYSTEM_CLOCK: Clock = { now: () => Date.now() as EpochMs };

export function buildAppDeps(env: Env, injected?: AppInjected): AppDeps {
  const e = env as unknown as Readonly<Record<string, unknown>>;
  const clock: Clock = injected?.clock ?? SYSTEM_CLOCK;
  const sink: LogSink = injected?.sink ?? productionSink;
  const scrub = makeScrubber(rawSecrets(e));

  const pruneApply = e.PRUNE_APPLY === "true";
  let logs = 0;
  const logger: ProviderLogger = {
    log(event, fields) {
      if (logs >= MAX_LOGS_PER_INVOCATION) return;
      logs += 1;
      try {
        sink({ kind: "log", event: safeEvent(event), fields: sanitizeFields(fields, scrub) });
      } catch {
        /* logging never breaks a handler */
      }
    },
  };
  let alertCount = 0;
  const alerts: AlertSink = {
    alert(a: Alert) {
      try {
        if (alertCount > MAX_ALERTS_PER_INVOCATION) return;
        alertCount += 1;
        if (alertCount > MAX_ALERTS_PER_INVOCATION) {
          sink({ kind: "alert", event: "alerts_suppressed", fields: { limit: MAX_ALERTS_PER_INVOCATION } });
          return;
        }
        sink({ kind: "alert", event: safeEvent(a?.code), fields: sanitizeFields(a?.fields, scrub) });
      } catch {
        /* an alert sink must not throw */
      }
    },
  };

  // The SINGLE config read. liveTransportEnabled can only be true once the live transport is wired (reviewed change).
  let config: ProviderConfig | null = null;
  try {
    config = readProviderConfig(e, { liveTransportEnabled: LIVE_TRANSPORT_WIRED && injected?.liveTransportEnabled === true });
  } catch (err) {
    const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "config_error";
    alerts.alert({ code: "provider_config_invalid", fields: { code } });
  }

  // No live FetchLike exists while LIVE_TRANSPORT_WIRED is false; the global fetch is never referenced here.
  const liveFetch: FetchLike | undefined = undefined;
  const recorder = injected?.recorder ?? createDenyRecorder();
  const httpClock = { now: () => Number(clock.now()) };
  // The ONLY transport construction in worker/src (selectHttpClient picks the deny client unless liveCallsAllowed).
  const transport = (allowedHosts: readonly string[]): HttpClient =>
    selectHttpClient({ config, ...(liveFetch === undefined ? {} : { fetch: liveFetch }), allowedHosts, logger, clock: httpClock, recorder });
  const bdHttp = transport(BRIGHTDATA_HOSTS);
  const usdaHttp = transport(USDA_HOSTS);
  const offHttp = transport(OFF_HOSTS);
  const liveTransport = false;

  const nowMs = (): number => Number(clock.now());
  const searchProvider = createBrightDataProvider({
    http: bdHttp,
    getCredential: () => config?.brightDataApiKey?.reveal() ?? null,
    logger,
    now: nowMs,
  });
  const db = env.DB;
  const listingReader: ListingNutritionReader = {
    async read(productId: ProductId) {
      const id = `listing_embedded:${productId}` as NutritionId;
      const m = await readNutritionFacts(db, [id]);
      const facts = m.get(id) ?? null;
      return facts === null ? null : { facts, panelText: null };
    },
  };
  const nutritionProviders: readonly NutritionProvider[] = [
    createListingProvider({ reader: listingReader, now: nowMs }),
    createUsdaProvider({ http: usdaHttp, getApiKey: () => config?.fdcApiKey?.reveal() ?? null, now: nowMs }),
    createOffProvider({ http: offHttp, userAgent: OFF_USER_AGENT, now: nowMs }),
  ];
  const ids: SweepIds = injected?.ids ?? { messageId: () => crypto.randomUUID(), traceId: () => crypto.randomUUID() };
  const ledgerCtx: LedgerCtx = { db, clock };
  const materialise: MaterialiseContext = Object.freeze({
    policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: DEFAULT_RANKING_VERSION,
  });
  const searchProducer = producer<SearchAdvanceMessage>(env.SEARCH_QUEUE);
  const nutritionProducer = producer<NutritionLookupMessage>(env.NUTRITION_QUEUE);

  return {
    db, clock, logger, alerts, ids, config, liveTransport, recorder, pruneApply, searchProvider, nutritionProviders, ledgerCtx, materialise,
    searchProducer, nutritionProducer,
    searchDeps(signal) {
      // config may be null: the stage gate treats anything but a validated config as closed
      return { db, clock, logger, alerts, signal, provider: searchProvider, config, ledgerCtx, nutritionProducer, ids };
    },
    nutritionDeps(signal) {
      const base: NutritionConsumerDeps = { db, clock, logger, alerts, signal, providers: nutritionProviders };
      return {
        ...base,
        // the validated config (null on a config error => gate closed): no USDA/OFF claim or call unless the live gate opens
        config,
        materialise,
        statementLimit: NUTRITION_STATEMENT_LIMIT_WITH_LISTING,
        markSearchCompleted: async (searchId: string) => {
          await markSearchCompleted(db, clock, { searchId });
        },
      };
    },
    sweepDeps() {
      return { db, clock, alerts, provider: searchProvider.id, searchProducer, nutritionProducer, ids, materialise, pruneApply };
    },
  };
}
