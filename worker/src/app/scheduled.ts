// scheduled() shell (M5 task C; queue-lifecycle.md 13). Dispatches the wrangler crons to the sweeper with the composed
// producers. Unknown cron => alert, no work. Errors are caught and alerted; never throws. Never starts a scrape.
import { buildAppDeps, type AppDeps } from "./compose";
import { runDailySweep, runFiveMinuteSweep, runHourlySweep } from "../scheduled/sweeper";
import type { Env } from "../index";

export const CRONS = { fiveMinute: "*/5 * * * *", hourly: "0 * * * *", daily: "0 3 * * *" } as const;

export type ScheduledRun = "five_minute" | "hourly" | "daily" | "unknown_cron" | "error";

function safeAlert(app: AppDeps, code: string, fields: Record<string, string | number | boolean | null>): void {
  try {
    app.alerts.alert({ code, fields });
  } catch {
    /* swallowed */
  }
}

export async function runScheduled(cron: unknown, app: AppDeps): Promise<ScheduledRun> {
  const c = typeof cron === "string" ? cron : "";
  try {
    if (c === CRONS.fiveMinute) {
      const r = await runFiveMinuteSweep(app.sweepDeps());
      app.logger.log("sweep_five_minute", { statements: r.statements, stoppedEarly: r.stoppedEarly, errors: r.errors.length });
      return "five_minute";
    }
    if (c === CRONS.hourly) {
      const r = await runHourlySweep(app.sweepDeps());
      app.logger.log("sweep_hourly", { statements: r.statements, stoppedEarly: r.stoppedEarly, errors: r.errors.length });
      if (r.opsSnapshot !== null) {
        const o = r.opsSnapshot;
        app.logger.log("ops_snapshot", {
          queued: o.searches.queued,
          fetching: o.searches.fetching,
          enriching: o.searches.enriching,
          oldestNonTerminalAgeMs: o.searches.oldestNonTerminalAgeMs,
          jobsOverdue: o.jobsOverdue,
          periodOpen: o.ledger.periodOpen,
          reservedEntries: o.ledger.reservedEntries,
          reservedUnits: o.ledger.reservedUnits,
          uncertainHeldEntries: o.ledger.uncertainHeldEntries,
          uncertainHeldUnits: o.ledger.uncertainHeldUnits,
          scrapingEnabled: String(o.flags.scrapingEnabled),
          externalTrip: String(o.flags.externalTrip),
          periodTripped: String(o.flags.periodTripped),
        });
      } else if (r.opsSnapshotFailed) {
        app.logger.log("ops_snapshot_error", {});
      }
      return "hourly";
    }
    if (c === CRONS.daily) {
      const r = await runDailySweep({ ...app.sweepDeps(), pruneApply: app.pruneApply });
      if (r.report === null) {
        safeAlert(app, "prune_error", { family: "prune", name: r.errorName ?? "error" });
      } else {
        const p = r.report;
        app.logger.log("sweep_daily", {
          mode: r.mode,
          statements: r.statements,
          searchesSelected: p.searchesSelected,
          rowsSearchResults: p.rows.search_results,
          rowsPageFetchState: p.rows.page_fetch_state,
          rowsSearchProducts: p.rows.search_products,
          rowsFetchSnapshots: p.rows.fetch_snapshots,
          rowsJobs: p.rows.jobs,
          rowsSearches: p.rows.searches,
          rowsRateLimitCounters: p.rows.rate_limit_counters,
          rowsRecentQueries: p.rows.recent_queries,
          skippedPreviousSearchOfActive: p.protectedSkipped.previousSearchOfActive,
          skippedActiveJob: p.protectedSkipped.activeJob,
          skippedOpenHold: p.protectedSkipped.openHold,
          skippedNonTerminalStatus: p.protectedSkipped.nonTerminalStatus,
          hasMore: p.hasMore,
          errors: p.errors.length,
        });
      }
      return "daily";
    }
    safeAlert(app, "unknown_cron", { cron: c.slice(0, 32) });
    return "unknown_cron";
  } catch (e) {
    safeAlert(app, "scheduled_error", { cron: c.slice(0, 32), name: e instanceof Error ? e.name : "non_error" });
    return "error";
  }
}

/** Production scheduled() entrypoint: deps from env only. */
export async function handleScheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  let app: AppDeps;
  try {
    app = buildAppDeps(env);
  } catch {
    return; // nothing can be alerted without deps; the next cron tick retries
  }
  await runScheduled(controller?.cron, app);
}
