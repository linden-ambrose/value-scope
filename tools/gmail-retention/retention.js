/**
 * Pure retention logic. No Gmail calls. Runs in Apps Script (global functions)
 * and in Node (module.exports at the bottom).
 *
 * TIMEZONE: all calendar arithmetic is done in UTC. Reason: it is deterministic
 * in Node and Apps Script regardless of the script/mailbox timezone setting.
 * Consequence: the threshold instant can differ from local-midnight reasoning by
 * a few hours; with a monthly run this is immaterial and always documented.
 */

var DEFAULT_MONTHS = 3;

function isValidDate_(d) {
  return Object.prototype.toString.call(d) === "[object Date]" && !isNaN(d.getTime());
}

/** Add n calendar months in UTC, clamping to the target month end (Nov 30 + 3 = Feb 28/29). */
function addCalendarMonths(date, n) {
  if (!isValidDate_(date)) throw new Error("invalid date");
  var total = date.getUTCFullYear() * 12 + date.getUTCMonth() + n;
  var year = Math.floor(total / 12);
  var month = total - year * 12;
  var lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  var day = Math.min(date.getUTCDate(), lastDay);
  return new Date(Date.UTC(year, month, day, date.getUTCHours(), date.getUTCMinutes(),
    date.getUTCSeconds(), date.getUTCMilliseconds()));
}

/** True when now >= lastMessageDate + months calendar months. Invalid input is never eligible. */
function isEligible(lastMessageDate, now, months) {
  if (months === undefined) months = DEFAULT_MONTHS;
  if (!isValidDate_(lastMessageDate) || !isValidDate_(now)) return false;
  return now.getTime() >= addCalendarMonths(lastMessageDate, months).getTime();
}

/**
 * Fails closed. Returns trash | keep_recent | keep_legal_hold | skip_ambiguous | skip_not_contact.
 * cfg: {contactLabel, legalHoldLabel, months}
 */
function classifyThread(thread, now, cfg) {
  if (!thread || !cfg || !cfg.contactLabel || !cfg.legalHoldLabel) return "skip_ambiguous";
  var labels = thread.labels;
  if (!Array.isArray(labels)) return "skip_ambiguous";
  for (var i = 0; i < labels.length; i++) {
    if (typeof labels[i] !== "string") return "skip_ambiguous";
  }
  if (labels.indexOf(cfg.contactLabel) === -1) return "skip_not_contact";
  if (thread.inTrash !== false && thread.inTrash !== undefined) return "skip_ambiguous";
  if (thread.inSpam !== false && thread.inSpam !== undefined) return "skip_ambiguous";
  var hold = String(cfg.legalHoldLabel).trim().toLowerCase();
  for (var j = 0; j < labels.length; j++) {
    if (labels[j].trim().toLowerCase() === hold) return "keep_legal_hold";
  }
  if (!isValidDate_(thread.lastMessageDate) || !isValidDate_(now)) return "skip_ambiguous";
  return isEligible(thread.lastMessageDate, now, cfg.months === undefined ? DEFAULT_MONTHS : cfg.months)
    ? "trash" : "keep_recent";
}

/** Returns {counts, trashIndexes}. */
function planRun(threads, now, cfg) {
  var counts = { scanned: 0, trash: 0, keep_recent: 0, keep_legal_hold: 0, skip_ambiguous: 0, skip_not_contact: 0 };
  var trashIndexes = [];
  for (var i = 0; i < threads.length; i++) {
    var c = classifyThread(threads[i], now, cfg);
    counts.scanned++;
    counts[c]++;
    if (c === "trash") trashIndexes.push(i);
  }
  return { counts: counts, trashIndexes: trashIndexes };
}

/** Counts and status only. No names, addresses, subjects or bodies. */
function summarise(counts, status, dryRun) {
  var out = { status: String(status), dryRun: dryRun === true };
  var keys = Object.keys(counts || {});
  for (var i = 0; i < keys.length; i++) {
    if (typeof counts[keys[i]] === "number") out[keys[i]] = counts[keys[i]];
  }
  return out;
}

if (typeof module !== "undefined") {
  module.exports = { addCalendarMonths: addCalendarMonths, isEligible: isEligible,
    classifyThread: classifyThread, planRun: planRun, summarise: summarise };
}
