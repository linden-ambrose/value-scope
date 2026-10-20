/**
 * Gmail contact retention adapter (Google Apps Script, standalone project).
 * Moves contact threads to TRASH only. Never permanently deletes. No Advanced Service.
 * Requires retention.js in the same project.
 */

// ---- Config ----
var DRY_RUN = true; // owner sets false only after reviewing inspectDryRun output
var CONTACT_LABEL = "ValueScope/Contact";
var LEGAL_HOLD_LABEL = "ValueScope/Legal-Hold";
var MONTHS = 3;
var BATCH = 100;                    // conservative; Gmail batch limit is UNVERIFIED
var TIME_BUDGET_MS = 4.5 * 60 * 1000; // under the 6 min execution limit
var MAX_RETRIES = 2;
var PROPERTY_KEY = "lastRunSummary";

// Resolve pure logic lazily (no top-level dependency on file load order).
function ret_() {
  if (typeof planRun === "function" && typeof summarise === "function") {
    return { planRun: planRun, summarise: summarise };
  }
  return require("./retention.js"); // Node only
}

function defaultCfg_() {
  return { dryRun: DRY_RUN, contactLabel: CONTACT_LABEL, legalHoldLabel: LEGAL_HOLD_LABEL,
    months: MONTHS, batch: BATCH, timeBudgetMs: TIME_BUDGET_MS, maxRetries: MAX_RETRIES };
}

function realServices_() {
  return {
    gmail: GmailApp,
    props: PropertiesService.getScriptProperties(),
    sleep: function (ms) { Utilities.sleep(ms); },
    log: function (s) { console.log(s); },
    nowMs: function () { return Date.now(); }
  };
}

/**
 * Core. DESIGN CHOICE: both labels are REQUIRED. If either is missing we throw
 * (fail closed) rather than risk ignoring a legal hold.
 */
function runRetentionWith(services, cfg) {
  var startMs = services.nowMs();
  var now = new Date(startMs);
  var counts = { scanned: 0, trash: 0, trashed: 0, keep_recent: 0, keep_legal_hold: 0,
    skip_ambiguous: 0, skip_not_contact: 0, failed_batches: 0 };
  var status = "ok";

  var phase = "read";
  function finish() {
    var summary = ret_().summarise(counts, status, cfg.dryRun);
    summary.phase = phase;
    summary.time = new Date(services.nowMs()).toISOString();
    try { services.props.setProperty(PROPERTY_KEY, JSON.stringify(summary)); } catch (e) { /* log only */ }
    services.log("retention " + JSON.stringify(summary));
    if (status !== "ok") throw new Error("retention run " + status);
    return summary;
  }
  function overBudget() { return services.nowMs() - startMs >= cfg.timeBudgetMs; }

  var contact, hold, threadObjs = [], facts = [];
  try {
    contact = services.gmail.getUserLabelByName(cfg.contactLabel);
    hold = services.gmail.getUserLabelByName(cfg.legalHoldLabel);
    if (contact && hold) readAll_();
  } catch (e) {
    status = "error";
    services.log("read phase failed");
  }
  if (!contact || !hold) {
    status = "error";
    services.log("required label missing or unreadable");
  }
  if (status === "error") { counts.scanned = facts.length; return finish(); }
  function readAll_() {
    // Phase 1: read everything (no mutation, so pagination is stable).
    var start = 0;
    while (true) {
      if (overBudget()) { status = "incomplete"; break; }
      var page = contact.getThreads(start, cfg.batch);
      if (!page || page.length === 0) break;
      for (var i = 0; i < page.length; i++) {
        var t = page[i], f;
        f = {
            labels: t.getLabels().map(function (l) { return l.getName(); }),
            lastMessageDate: t.getLastMessageDate(),
            inTrash: typeof t.isInTrash === "function" ? t.isInTrash() : undefined,
            inSpam: typeof t.isInSpam === "function" ? t.isInSpam() : undefined
        };
        threadObjs.push(t); facts.push(f);
      }
      if (page.length < cfg.batch) break;
      start += page.length;
    }
  }

  var plan = ret_().planRun(facts, now, cfg);
  var k = Object.keys(plan.counts);
  for (var c = 0; c < k.length; c++) counts[k[c]] = plan.counts[k[c]];

  phase = "trash";
  // Phase 2: act (trash only, never delete).
  if (!cfg.dryRun) {
    for (var b = 0; b < plan.trashIndexes.length; b += cfg.batch) {
      if (overBudget()) { if (status === "ok") status = "incomplete"; break; }
      var idx = plan.trashIndexes.slice(b, b + cfg.batch);
      var batch = idx.map(function (n) { return threadObjs[n]; });
      var done = false;
      for (var attempt = 0; attempt <= cfg.maxRetries && !done; attempt++) {
        try { services.gmail.moveThreadsToTrash(batch); done = true; }
        catch (e) { if (attempt < cfg.maxRetries) services.sleep(1000 * Math.pow(2, attempt)); }
      }
      if (done) counts.trashed += batch.length;
      else { counts.failed_batches++; status = "error"; }
    }
  }
  return finish();
}

function runRetention() {
  return runRetentionWith(realServices_(), defaultCfg_());
}

/** Dry run: DRY_RUN forced true, nothing is trashed. */
function inspectDryRun() {
  var cfg = defaultCfg_();
  cfg.dryRun = true;
  return runRetentionWith(realServices_(), cfg);
}

/** OWNER-RUN ONLY, after approval. Not called anywhere. */
function installMonthlyTrigger() {
  ScriptApp.newTrigger("runRetention").timeBased().onMonthDay(1).atHour(3).create();
}

if (typeof module !== "undefined") {
  module.exports = { runRetentionWith: runRetentionWith, defaultCfg_: defaultCfg_ };
}
