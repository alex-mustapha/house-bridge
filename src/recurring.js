// Free replacement for Linear's paid "recurring issues" feature.
//
// PRIMARY source: template tickets in a Linear project (default "Recurring").
// Cadence is expressed with LABELS; the description is free for a checklist and
// is copied verbatim onto each spawned chore. No code edit / deploy needed.
//
//   frequency label (pick one): daily | weekly | biweekly | triweekly |
//                               semi-monthly | monthly | bimonthly |
//                               semi-annually | annually
//   weekday labels (weekly/biweekly/triweekly; pick any): monday .. sunday
//                               -> omit on a weekly-family chore for "any day":
//                                  due Sunday (or N spread days via `count:`)
//   month labels (any cadence; pick any): january .. december
//                               -> limits recurrence to those months, every year
//                                  (e.g. a weekly chore only May–Sep). For
//                                  monthly-family cadences they also pick which
//                                  month(s) the cycle lands on.
//   day-of-month label (monthly/bimonthly/semi-annually/annually): first | middle | last
//                               -> 1st / 15th / last day of month
//   weekdays-only               (optional, monthly-family) -> if that day falls on
//                               a weekend, move to the nearest weekday (Sat->Fri,
//                               Sun->Mon), never crossing out of the month. For
//                               chores that need a bank/market/office open.
//   skip | replace (| always)   (optional collision policy; default replace)
//   paused                       (optional) -> stop generating until removed
//   silent                       (optional) -> generate without a Discord post
//
//   Description directives (optional; parsed then stripped from the copy):
//     week: even | odd      which week for biweekly (default even/0)
//     week: 0 | 1 | 2       which week for triweekly (default 0)
//     dueafter: 2           due date N days out (default today)
//     window: 2             the chore may be done from its due date through N
//                           days after; the END of that span is the deadline
//                           everywhere (digest, recap, chore_log, insights).
//                           `grace: 2` is the older name for the same thing.
//     count: 3              "anyday" chore: times/week on auto-spread days
//     estimate: 30m         time (e.g. 30m, 1h30m); weekly balance is by time
//     effort: 1..5          difficulty (1 easiest, 5 hardest); scales the balance
//                           cost on top of time (long-but-easy counts less)
//     every: N[d|w|m]       rolling interval from `start:` — d=days (default),
//                           w=weeks, m=calendar months. No frequency label needed.
//     opposite: <title>     assign the other person from that chore on the same day
//     same: <title>         assign the SAME person as that chore on the same day
//                           (mirror of `opposite:`; use for a follow-on chore
//                           that should stay with whoever owns the first)
//     start: 2026-06-27     first eligible date; also anchors the every-N-weeks cycle
//     end: 2026-10-31       last eligible date; stops recurring after it
//
//   Every other label (e.g. "kitchen") is copied onto the spawned chore.
//
// SECONDARY source: the static RECURRING array below — optional, for chores you
// prefer to keep in code. Leave it empty to rely entirely on Linear.

import {
  getTeamId,
  getLabelIds,
  createIssue,
  findOpenIssuesByTitle,
  archiveIssue,
  fetchRecurringTemplates,
  getUsers,
  getIssueByIdentifier,
  getTodoStateId,
  getProjectId,
  fetchRollingContext,
  fetchSpawned,
  fetchRecentSpawned,
  fetchTemplatesForAnnotation,
  upsertComment,
  getViewerId,
  assignIssue,
} from "./linear.js";
import { choresProject, choresTeam, recurringProject } from "./config.js";
import { getActivePauses, pausesOn, markPauseCleared } from "./pauses.js";
import { getWeightResolver } from "./weights.js";
import { daysToWeekEnd, addDays } from "./window.js";
import { nextRollingDue, nextRollingAssignee } from "./rolling.js";
import { claimCreate, releaseCreateClaim } from "./db.js";

const MON_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SCHEDULE_MARKER = "🔁 **Schedule**";

const WEEKDAYS = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const CADENCE = new Set([
  "daily",
  "weekly",
  "biweekly",
  "triweekly",
  "semi-monthly",
  "monthly",
  "bimonthly",
  "semi-annually",
  "annually",
]);

const DAY_OF_MONTH = new Set(["first", "middle", "last"]);

// Keep a monthly-family chore off Saturdays and Sundays. For chores that can
// only be done on a business day — anything involving a bank, a market, or an
// office — landing on the 15th is useless when the 15th is a Sunday. Label
// spellings are normalized (whitespace stripped, lowercased) before this test.
const WEEKDAYS_ONLY = new Set(["weekdays-only", "weekdaysonly", "weekday", "businessday"]);

const ONMISS = new Set(["always", "skip", "replace"]);

// "anyday" chores (weekly-family cadence with no weekday label) get weekday(s)
// synthesized by how many times per week they run (`count:`), spread across the
// week so generation/assignment/annotation all work via the normal weekly path.
// Default effort (minutes) for a chore with no `estimate:` — so unestimated
// chores still balance ≈evenly by count.
const DEFAULT_EST_MIN = 15;

// effort: 1..5 -> a multiplier on the time-based cost, centered on 3 (neutral).
// A long-but-easy chore (effort 1) counts half its minutes; a short-but-grueling
// one (effort 5) counts double. Absent/3 leaves the cost unchanged.
const EFFORT_MULT = { 1: 0.5, 2: 0.75, 3: 1, 4: 1.5, 5: 2 };
export const effortMultiplier = (effort) => EFFORT_MULT[effort] ?? 1;

// The balancing cost of one chore occurrence: effort-adjusted minutes.
export const choreCost = (estimate, effort) =>
  (estimate || DEFAULT_EST_MIN) * effortMultiplier(effort);

const ANYDAY_SPREAD = {
  1: ["sunday"], // once — due end of week
  2: ["wednesday", "sunday"],
  3: ["monday", "wednesday", "friday"],
  4: ["monday", "wednesday", "friday", "sunday"],
  5: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  6: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
  7: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
};

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9,
  sept: 9, oct: 10, nov: 11, dec: 12,
};

// Optional in-code chores. teamKey + label NAMES + cadence fields.
export const RECURRING = [
  // { title: "Pay rent", teamKey: "CHO", cadence: "monthly", dom: "first", dueAfterDays: 3 },
];

// Extract cadence from a template's labels. Returns the parsed config plus the
// IDs of the "real" labels (everything not a cadence directive) to copy along.
export function parseLabelConfig(labelNodes) {
  const config = {};
  const passthroughLabelIds = [];

  for (const l of labelNodes) {
    const name = l.name.toLowerCase().replace(/\s+/g, "");
    if (CADENCE.has(name)) {
      config.cadence = name;
    } else if (name in WEEKDAYS) {
      (config.days ||= []).push(name); // monday..sunday (weekly/biweekly)
    } else if (DAY_OF_MONTH.has(name)) {
      config.dom = name; // first | middle | last
    } else if (ONMISS.has(name)) {
      config.onExisting = name; // skip | replace | always
    } else if (name in MONTHS) {
      (config.months ||= []).push(MONTHS[name]); // jan..dec (annual/semi/bimonthly)
    } else if (WEEKDAYS_ONLY.has(name)) {
      config.weekdaysOnly = true; // nudge weekend landings onto a weekday
    } else if (name === "paused") {
      config.paused = true; // skip generation while present
    } else {
      passthroughLabelIds.push(l.id); // a real label (room, etc.)
    }
  }
  return { config, passthroughLabelIds };
}

// "30m" / "1h" / "1h30m" / "45" -> minutes. Used by `estimate:`.
export function parseDuration(s) {
  const t = (s || "").trim().toLowerCase();
  let min = 0;
  let matched = false;
  const h = t.match(/(\d+)\s*h/);
  if (h) { min += parseInt(h[1], 10) * 60; matched = true; }
  const m = t.match(/(\d+)\s*m/);
  if (m) { min += parseInt(m[1], 10); matched = true; }
  if (!matched) { const n = parseInt(t, 10); if (!Number.isNaN(n)) min = n; }
  return min > 0 ? min : undefined;
}

// week/dueafter/opposite/start/end/count/estimate live in the description;
// parsed then stripped. (Months come from labels only.)
const DESC_DIRECTIVE_RE =
  /^\s*(week|dueafter|opposite|same|start|end|count|estimate|effort|every|assign|window|grace|days)\s*:/i;
export function parseDescriptionConfig(description) {
  const cfg = {};
  if (!description) return cfg;

  // count: N -> times per week for an "anyday" chore (1..7).
  const cnt = description.match(/^\s*count\s*:\s*(\d+)\s*$/im);
  if (cnt) cfg.count = Math.max(1, Math.min(7, parseInt(cnt[1], 10)));
  // estimate: 30m / 1h30m -> effort in minutes (weights the weekly balance).
  const est = description.match(/^\s*estimate\s*:\s*(.+)$/im);
  if (est) cfg.estimate = parseDuration(est[1]);
  // effort: 1..5 -> difficulty (1 easiest, 5 hardest). Scales the balance cost
  // on top of time, so a long-but-easy chore counts less than its minutes.
  const eff = description.match(/^\s*effort\s*:\s*([1-5])\s*$/im);
  if (eff) cfg.effort = parseInt(eff[1], 10);
  // every: N[d|w|m] -> rolling interval anchored on `start:`. No frequency label
  // needed. Units: d=days (default), w=weeks (×7 days), m=calendar months
  // (same day-of-month, N months apart). e.g. "every: 3d", "every: 2w", "every: 3m".
  const ev = description.match(/^\s*every\s*:\s*(\d{1,3})\s*(d|w|m)?\s*$/im);
  if (ev) {
    const n = Math.max(1, parseInt(ev[1], 10));
    const unit = (ev[2] || "d").toLowerCase();
    if (unit === "m") cfg.intervalMonths = n;
    else cfg.intervalDays = unit === "w" ? n * 7 : n;
  }
  // days: rhythm | required -> what the chore's weekday labels MEAN.
  //
  //   required (default)  something outside the house sets the day: bin
  //                       collection, a robot's run days, a real deadline.
  //                       Missing that day is a genuine failure.
  //   rhythm              the days are a beat someone chose to spread load, so
  //                       the chore is judged at the END of its period instead.
  //                       Cook Dinner on Mon/Wed/Fri: a Thursday dinner
  //                       satisfies Wednesday's slot, because the week still
  //                       got its three dinners.
  //
  // DECLARED, not inferred. This used to be guessed from "has more than one
  // weekday", which handed `Prep for Cooper` (Sun/Tue/Fri — the robot's run
  // days) a window stretching to Sunday. Nothing in the data tells those two
  // cases apart; only whoever set the template up knows. Defaulting to
  // `required` means an un-migrated template cannot gain a window silently.
  const dm = description.match(/^\s*days\s*:\s*(rhythm|required)\s*$/im);
  if (dm) cfg.dayMode = dm[1].toLowerCase();
  // week phase for biweekly (even/odd) and triweekly (0/1/2).
  const weekLine = description.match(/^\s*week\s*:\s*(even|odd|\d+)\s*$/im);
  if (weekLine) {
    const w = weekLine[1].toLowerCase();
    cfg.weekPhase = w === "even" ? 0 : w === "odd" ? 1 : parseInt(w, 10);
  }
  const da = description.match(/^\s*dueafter\s*:\s*(\d{1,3})\s*$/im);
  if (da) cfg.dueAfterDays = parseInt(da[1], 10);
  // window: N -> the chore may be completed any time from its due date through
  // N days after it. The END of that span is the deadline, everywhere: the
  // digest, the recap, the stored chore_log status and the monthly review all
  // read it through ./window.js.
  //
  // `grace: N` is the older spelling of the same thing and still parses. The
  // name was the bug: it read as "forgiveness for being late", so every
  // surface except the digest kept measuring lateness from the due date and
  // filed in-window completions as late (82 of 146 of them, as of 2026-12-05).
  const gr = description.match(/^\s*(?:window|grace)\s*:\s*(\d{1,2})\s*$/im);
  if (gr) cfg.graceDays = Math.max(0, Math.min(30, parseInt(gr[1], 10)));
  // opposite: <chore title> -> assign the other member from that chore this run
  const opp = description.match(/^\s*opposite\s*:\s*(.+)$/im);
  if (opp) cfg.opposite = opp[1].trim();
  // same: <chore title> -> assign whoever owns that chore on the same day. The
  // mirror of `opposite:`, for a follow-on chore that should travel with the
  // first rather than away from it.
  const sameLine = description.match(/^\s*same\s*:\s*(.+)$/im);
  if (sameLine) cfg.same = sameLine[1].trim();
  // assign: monday=Kristal, wednesday=Kristal, friday=Alex
  //   -> per-weekday fixed owner on ONE template, instead of duplicating the
  //   template per person. Names resolve the same loose way as elsewhere (see
  //   resolveAssignDays). Weekdays not listed fall through to normal rotation,
  //   so `assign: friday=Alex` pins only Fridays. A template-level assignee
  //   still wins outright — this is for splitting a title across people.
  const asn = description.match(/^\s*assign\s*:\s*(.+)$/im);
  if (asn) {
    const map = {};
    for (const part of asn[1].split(/[,;]/)) {
      const m = part.match(/^\s*([a-z]+)\s*=\s*(.+?)\s*$/i);
      if (!m) continue;
      const day = m[1].toLowerCase();
      if (!(day in WEEKDAYS)) continue; // ignore junk rather than failing the template
      map[day] = m[2].trim();
    }
    if (Object.keys(map).length) cfg.assignDays = map;
  }
  // start: YYYY-MM-DD -> first eligible date; also anchors the biweekly/triweekly cycle
  const st = description.match(/^\s*start\s*:\s*(\d{4}-\d{2}-\d{2})\s*$/im);
  if (st) cfg.start = st[1];
  // end: YYYY-MM-DD -> last eligible date; stops recurring after it
  const en = description.match(/^\s*end\s*:\s*(\d{4}-\d{2}-\d{2})\s*$/im);
  if (en) cfg.end = en[1];
  return cfg;
}
function stripDescription(description) {
  if (!description) return undefined;
  const body = description
    .split("\n")
    .filter((line) => !DESC_DIRECTIVE_RE.test(line))
    .join("\n")
    .trim();
  return body || undefined;
}

// Resolve the comma-separated ROTATION_MEMBERS (names or emails) to user IDs,
// in order. The order defines the alternation (first listed gets a fresh chore).
function matchMembers(spec, users) {
  const ids = [];
  for (const raw of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const tok = raw.toLowerCase();
    const exact = users.find(
      (u) =>
        (u.email || "").toLowerCase() === tok ||
        (u.displayName || "").toLowerCase() === tok ||
        (u.name || "").toLowerCase() === tok,
    );
    const fuzzy =
      exact ||
      users.find(
        (u) =>
          (u.displayName || "").toLowerCase().includes(tok) ||
          (u.name || "").toLowerCase().includes(tok),
      );
    if (fuzzy) {
      ids.push(fuzzy.id);
      console.log(`Rotation: "${raw}" -> ${fuzzy.name || fuzzy.displayName}`);
    } else {
      console.warn(`Rotation: no user matched "${raw}"`);
    }
  }
  return ids;
}

// The hour of the day in Eastern, 0-23. Cloudflare cron is UTC and has no idea
// daylight saving exists, so a single UTC trigger cannot hold a fixed local
// time: "0 10 * * *" was 6am through the summer and silently became 5am on
// Nov 1. Rather than hand-editing the crontab twice a year — which is what the
// old comment in wrangler.toml asked for, and nobody did — the Worker fires on
// BOTH candidate UTC hours and uses this to run on the one that is actually
// 8am here. Same trick, same timezone source, as localDate.
export function localHour(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(now);
  // Intl renders midnight as "24" in some ICU versions, so fold it back to 0.
  return +parts.find((x) => x.type === "hour").value % 24;
}

// Current date in America/New_York (Eastern). Computing the day in local time
// (not UTC) means weekday / day-of-month / week-phase / due dates reflect the
// household's actual calendar day no matter when the UTC cron fires. DST-safe.
export function localDate(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  const year = +get("year");
  const month = +get("month");
  const day = +get("day");
  const utcMidnight = Date.UTC(year, month - 1, day);
  return {
    ymd: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: new Date(utcMidnight).getUTCDay(),
    dom: day,
    month,
    year,
    weekIndex: Math.floor(utcMidnight / 86_400_000 / 7),
  };
}

function lastDayOfMonth(L) {
  return new Date(Date.UTC(L.year, L.month, 0)).getUTCDate();
}

// Day of week (0=Sun .. 6=Sat) for a given day-of-month in L's month.
const domWeekday = (L, day) => new Date(Date.UTC(L.year, L.month - 1, day)).getUTCDay();

// first -> 1, middle -> 15, last -> last day; default first.
//
// With `weekdays-only`, a target that lands on a weekend moves to the nearest
// weekday: Saturday back to Friday, Sunday forward to Monday. That's the usual
// business-day convention and it never moves the chore more than one day.
//
// It also never leaves the month, which would silently change which cycle the
// chore belongs to (or skip it entirely, since `isDueToday` is asked about one
// day at a time): `first` on a Saturday can't go back to Friday, so it goes
// forward to Monday, and `last` on a Sunday can't go forward to Monday, so it
// goes back to Friday.
//
// Scope: this feeds `onTargetDay`, so it applies to monthly / bimonthly /
// semi-annually / annually. `semi-monthly` computes its own days and the
// weekly family is already pinned by weekday labels.
export function targetDayOfMonth(chore, L) {
  const base =
    chore.dom === "middle" ? 15 : chore.dom === "last" ? lastDayOfMonth(L) : 1;
  if (!chore.weekdaysOnly) return base;
  const wd = domWeekday(L, base);
  if (wd !== 0 && wd !== 6) return base; // already a weekday
  const last = lastDayOfMonth(L);
  if (wd === 6) {
    const friday = base - 1;
    return friday >= 1 ? friday : base + 2; // Sat -> Fri, else Mon
  }
  const monday = base + 1;
  return monday <= last ? monday : base - 2; // Sun -> Mon, else Fri
}

// Append a link back to the source template so any spawned chore has a one-click
// path to edit its definition.
export function withTemplateLink(description, url) {
  if (!url) return description || "";
  return `${description ? `${description}\n\n` : ""}— [recurring template ↗](${url})`;
}

// Absolute month index (year*12 + month) of a YYYY-MM-DD date, for anchoring
// every-N-months cadences to a template's start month.
function monthIndexOf(ymd) {
  const [y, m] = ymd.split("-").map(Number);
  return y * 12 + (m - 1);
}

export function isDueToday(chore, now) {
  const L = localDate(now);
  if (chore.start && L.ymd < chore.start) return false; // hasn't started yet
  if (chore.end && L.ymd > chore.end) return false; // past its end date
  // Month labels gate every cadence (seasonal, repeats yearly). For monthly-family
  // cadences monthlyDue also reads months to pick the landing month.
  if (chore.months?.length && !chore.months.includes(L.month)) return false;
  const onWeekday = (chore.days || []).map((d) => WEEKDAYS[d]).includes(L.weekday);
  const onTargetDay = L.dom === targetDayOfMonth(chore, L);
  // A start date anchors the every-N-weeks cycle; otherwise use the week: phase.
  const phase = (n) =>
    chore.anchorWeek != null ? ((chore.anchorWeek % n) + n) % n : (chore.weekPhase ?? 0);
  // Every-N-months cadence on the target day. Explicit month labels win; else a
  // start date anchors the cycle to its own month; else a fixed fallback set.
  const Lmi = L.year * 12 + (L.month - 1);
  const monthlyDue = (n, fallback) => {
    if (!onTargetDay) return false;
    if (chore.months?.length) return chore.months.includes(L.month);
    if (chore.anchorMonth != null) return (((Lmi - chore.anchorMonth) % n) + n) % n === 0;
    return fallback.includes(L.month);
  };

  switch (chore.cadence) {
    case "daily":
      return true;
    case "interval": {
      // Every N days, counting from the `start:` anchor (required).
      if (!chore.intervalDays || !chore.start) return false;
      const [sy, sm, sd] = chore.start.split("-").map(Number);
      const diff = Math.round((Date.UTC(L.year, L.month - 1, L.dom) - Date.UTC(sy, sm - 1, sd)) / 86_400_000);
      return diff >= 0 && diff % chore.intervalDays === 0;
    }
    case "month-interval": {
      // Every N calendar months from `start:`, on the start's day-of-month
      // (clamped to the last day for short months).
      if (!chore.intervalMonths || !chore.start || chore.anchorMonth == null) return false;
      const startDom = Number(chore.start.slice(8, 10));
      if (L.dom !== Math.min(startDom, lastDayOfMonth(L))) return false;
      const monthsApart = L.year * 12 + (L.month - 1) - chore.anchorMonth;
      return monthsApart >= 0 && monthsApart % chore.intervalMonths === 0;
    }
    case "weekly":
      return onWeekday;
    case "biweekly":
      return onWeekday && L.weekIndex % 2 === phase(2);
    case "triweekly":
      return onWeekday && L.weekIndex % 3 === phase(3);
    case "semi-monthly": {
      // Twice a month: anchored to the start day (and ~15 days later) if a start
      // date is given; otherwise the conventional 1st and 15th.
      if (chore.start) {
        const last = lastDayOfMonth(L);
        const d0 = Math.min(Number(chore.start.slice(8, 10)), last);
        const d1 = Math.min(d0 + 15, last);
        return L.dom === d0 || L.dom === d1;
      }
      return L.dom === 1 || L.dom === 15;
    }
    case "monthly":
      return onTargetDay;
    case "bimonthly":
      return monthlyDue(2, [1, 3, 5, 7, 9, 11]);
    case "semi-annually":
      return monthlyDue(6, [1, 7]);
    case "annually":
      return monthlyDue(12, [1]);
    default:
      console.error(`Unknown/absent cadence for "${chore.title}"`);
      return false;
  }
}

// The scheduling shape of a chore, derived from its labels plus description
// directives. THE one place this is built.
//
// It lived in three parallel copies — buildDefs (what actually generates),
// summarizeTemplate (what /describe reports) and annotateTemplates (the schedule
// comment written back onto the template) — and they drifted exactly as you
// would expect. `weekdays-only` was added to the first two, so annotateTemplates
// kept writing "Monthly on the 15th" onto the investment templates with no
// mention of it; `paused` had the same problem a day earlier. Add a scheduling
// directive here and all three surfaces pick it up at once.
export function scheduleFromConfig(config, descCfg) {
  // `every:` is a self-contained cadence. Deriving it HERE rather than only in
  // buildDefs matters: describeSchedule, summarizeTemplate and annotateTemplates
  // all build their shape through this function, and without it a rolling
  // template described as "—". Idempotent, so buildDefs setting it first is
  // harmless.
  if (!config.cadence && (descCfg?.intervalDays || descCfg?.intervalMonths)) {
    config = { ...config, cadence: descCfg.intervalMonths ? "month-interval" : "interval" };
  }
  // "anyday": a weekly-family chore with no weekday label runs `count` times
  // per week on auto-spread days (default once, due Sunday).
  const weeklyFamily = ["weekly", "biweekly", "triweekly"].includes(config.cadence);
  const anyday = weeklyFamily && !(config.days && config.days.length);
  const count = anyday ? descCfg.count || 1 : undefined;
  return {
    cadence: config.cadence,
    days: anyday ? ANYDAY_SPREAD[count] : config.days,
    anyday,
    count,
    estimate: descCfg.estimate,
    effort: descCfg.effort,
    intervalDays: descCfg.intervalDays,
    intervalMonths: descCfg.intervalMonths,
    dom: config.dom,
    // What the weekday labels mean, and whether this chore has a day at all.
    // Both live here so /describe, annotateTemplates and buildDefs cannot
    // disagree — that has happened three times in this file.
    dayMode: descCfg.dayMode === "rhythm" ? "rhythm" : "required",
    rolling: !(config.days && config.days.length) && !!(descCfg.intervalDays || descCfg.intervalMonths),
    graceDays: descCfg.graceDays,
    weekdaysOnly: config.weekdaysOnly,
    months: config.months,
    weekPhase: descCfg.weekPhase,
    start: descCfg.start,
    end: descCfg.end,
    anchorWeek: descCfg.start
      ? localDate(new Date(`${descCfg.start}T12:00:00Z`)).weekIndex
      : undefined,
    anchorMonth: descCfg.start ? monthIndexOf(descCfg.start) : undefined,
  };
}

// Normalize both sources into a common shape with teamId + labelIds resolved.
async function buildDefs(env) {
  const defs = [];

  // Linear templates (primary).
  try {
    const projectName = recurringProject(env);
    const templates = await fetchRecurringTemplates(env, projectName);
    for (const t of templates) {
      const { config, passthroughLabelIds } = parseLabelConfig(t.labels?.nodes || []);
      const descCfg = parseDescriptionConfig(t.description);
      // `every:` is a self-contained cadence: no frequency label needed, and no
      // `start:` anchor either. A rolling chore counts from its last COMPLETION,
      // so demanding a start date was asking for an anchor the model no longer
      // uses — and it silently skipped the template when it was missing.
      // `start:` keeps only its "not before this date" meaning.
      if ((descCfg.intervalDays || descCfg.intervalMonths) && !config.cadence) {
        config.cadence = descCfg.intervalMonths ? "month-interval" : "interval";
      }
      if (!config.cadence) {
        console.warn(`Template "${t.title}" has no frequency label — skipping.`);
        continue;
      }
      if (config.paused) continue; // `paused` label -> don't generate
      defs.push({
        title: t.title,
        teamId: t.team?.id,
        labelIds: passthroughLabelIds,
        description: stripDescription(t.description),
        templateUrl: t.url, // link back to the template from the spawned chore
        // Default comes from the cadence (weekly-or-more-frequent is forgiven,
        // anything rarer stands until done); an explicit label overrides it.
        onExisting:
          config.onExisting ||
          defaultOnMiss({ cadence: config.cadence, intervalDays: descCfg.intervalDays }),
        ...scheduleFromConfig(config, descCfg),
        // Assignment and creation concerns, not scheduling — these stay here
        // because only generation uses them.
        dueAfterDays: descCfg.dueAfterDays,
        opposite: descCfg.opposite, // assign opposite of this chore's owner
        same: descCfg.same, // assign the SAME person as this chore's owner
        assigneeId: t.assignee?.id, // explicit owner on the template = fixed
        assignDays: descCfg.assignDays, // per-weekday fixed owners (names, resolved later)
      });
    }
  } catch (err) {
    console.error("Reading recurring templates failed:", err);
  }

  // Static array (secondary).
  for (const c of RECURRING) {
    defs.push({
      ...c,
      teamId: await getTeamId(env, c.teamKey),
      labelIds: await getLabelIds(env, c.labels),
      onExisting: c.onExisting || "always",
    });
  }

  return defs;
}

// Titles ("teamId::title") of templates currently carrying the `paused` label —
// used to retract their already-materialized future chores (buildDefs drops
// paused templates, so the reconciler can't see them otherwise).
async function pausedTemplateTitles(env) {
  const out = new Set();
  try {
    const tpls = await fetchRecurringTemplates(env, recurringProject(env));
    for (const t of tpls) {
      const paused = (t.labels?.nodes || []).some((l) => (l.name || "").toLowerCase() === "paused");
      if (paused && t.team?.id) out.add(`${t.team.id}::${t.title}`);
    }
  } catch (err) {
    console.error("pausedTemplateTitles failed:", err);
  }
  return out;
}

// Manually archive an issue and spawn a fresh copy (same title/team/labels/
// description), rotating the assignee to the other member. Used by /replace.
export async function forceReplace(env, identifier) {
  const issue = await getIssueByIdentifier(env, identifier);
  if (!issue) {
    console.error(`Replace: issue "${identifier}" not found`);
    return { ok: false, reason: "not found" };
  }
  await archiveIssue(env, issue.id);

  let assigneeId = issue.assignee?.id;
  if (env.ROTATION_MEMBERS) {
    const rotation = matchMembers(env.ROTATION_MEMBERS, await getUsers(env));
    if (rotation.length >= 2) {
      const idx = rotation.indexOf(issue.assignee?.id);
      assigneeId = rotation[(idx + 1) % rotation.length];
    }
  }

  const today = localDate(new Date()).ymd;
  const result = await createIssue(env, {
    teamId: issue.team.id,
    title: issue.title,
    description: issue.description,
    dueDate: today,
    labelIds: (issue.labels?.nodes || []).map((l) => l.id),
    assigneeId,
    stateId: await getTodoStateId(env, issue.team.id),
    projectId: await getProjectId(env, choresProject(env)),
  });
  if (result?.success) {
    console.log(`Replaced ${identifier} -> ${result.issue?.identifier}`);
  }
  return { ok: !!result?.success, identifier: result?.issue?.identifier };
}

// Spawn every chore due on `now`'s local date — handling assignment (rotation +
// "opposite" coupling) and the overdue-only replace policy. `defs`/`rotation`
// are passed in so a whole week can be generated without re-fetching.
// Establish the coming week's chores (today + next 6 days), each on its real due
// day. Assignment is balanced across the whole week (≈50/50, accounting for
// fixed owners and "opposite" pairs) instead of per-chore alternation, so weeks
// aren't lopsided. Run weekly (during the Monday recap), not daily.
export async function runWeek(env, opts = {}) {
  // ROTATION_MEMBERS is load-bearing and lives outside the repo. Every consumer
  // is written `if (env.ROTATION_MEMBERS)`, so losing it would not error — it
  // would silently stop alternating and hand chores out by fallback, which is
  // the exact bug this system was built to fix and the one hardest to notice.
  // It will always just be the two of us, so the only real risk is losing it.
  if (!env.ROTATION_MEMBERS) {
    console.error(
      "ROTATION_MEMBERS is not set — rotation is DISABLED and assignment will not " +
        "alternate. Expected a comma-separated list of Linear user names.",
    );
  }
  const defs = await buildDefs(env);
  if (!defs.length) return { created: 0, archived: 0, moved: 0, remaining: 0, capped: false };

  const users = await getUsers(env);
  let rotation = [];
  if (env.ROTATION_MEMBERS) {
    rotation = matchMembers(env.ROTATION_MEMBERS, users);
    if (rotation.length < 2) {
      console.warn(`Rotation disabled: matched ${rotation.length} member(s), need 2.`);
      rotation = [];
    }
  }

  // Pauses: global (skip all), chore (skip that title), user (drop from rotation
  // + skip their fixed chores) — each only on dates within its window.
  const pauses = await getActivePauses(env);
  const nameToId = (name) => {
    const want = (name || "").toLowerCase();
    const u = users.find((x) => [x.displayName, x.name].some((n) => (n || "").toLowerCase().includes(want)));
    return u?.id || null;
  };
  // Resolve user-pause targets to ids once; map kept with their windows.
  const userPauses = pauses
    .filter((p) => p.scope === "user")
    .map((p) => ({ ...p, userId: nameToId(p.target) }))
    .filter((p) => p.userId);
  const pausedUserIdsOn = (ymd) =>
    userPauses.filter((p) => ymd >= p.start_date && ymd <= p.end_date).map((p) => p.userId);

  // Prefetch per team (a few queries total) so planning needs no per-chore
  // lookups and the week stays under the Worker subrequest cap.
  const base = new Date();
  const todayYmd = localDate(base).ymd;
  // How many days ahead to materialize (default 7). A larger window is a
  // one-time fill; later runs only add the new far days (dedup skips the rest).
  const horizonDays = Math.max(1, parseInt(env.GEN_HORIZON_DAYS || "7", 10) || 7);
  const horizonEnd = localDate(new Date(base.getTime() + (horizonDays - 1) * 86_400_000)).ymd;
  const isOpen = (n) => !["completed", "canceled"].includes(n.state?.type);

  const projectName = choresProject(env);
  const projectId = await getProjectId(env, projectName);

  const ctx = { todoStates: {}, spawned: {}, lastByTitle: {} };
  const teamIds = [...new Set(defs.map((c) => c.teamId).filter(Boolean))];
  for (const teamId of teamIds) {
    ctx.todoStates[teamId] = await getTodoStateId(env, teamId);
    ctx.spawned[teamId] = await fetchSpawned(env, teamId, projectName);

    const recent = await fetchRecentSpawned(env, teamId, projectName);
    recent.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    const lbt = {};
    for (const n of recent) if (!(n.title in lbt)) lbt[n.title] = n.assignee?.id || null;
    ctx.lastByTitle[teamId] = lbt;
  }

  // Dedup set: an occurrence already exists for this (team, title, due date).
  const existing = new Set();
  for (const teamId of teamIds) {
    for (const n of ctx.spawned[teamId]) {
      if (n.dueDate) existing.add(`${teamId}::${n.title}@${n.dueDate}`);
    }
  }

  // PLAN: one entry per (chore, day-it's-due) across the horizon, skipping any
  // occurrence that already exists. `correctKeys` is the full set the current
  // templates produce in-window (before dedup) — used below to reconcile chores
  // whose template moved them to a different day.
  const plan = [];
  const correctKeys = new Set();
  for (let d = 0; d < horizonDays; d++) {
    const L = localDate(new Date(base.getTime() + d * 86_400_000));
    for (const c of defs) {
      // Rolling chores have no calendar days to land on: exactly one instance
      // exists at a time and the next is created when the last is COMPLETED
      // (see `runRolling`). Materializing them here would put a second copy on
      // the board next to the live one, which is the pile-up the whole model
      // exists to avoid.
      if (c.rolling) continue;
      if (!c.teamId || !isDueToday(c, new Date(`${L.ymd}T12:00:00Z`))) continue;
      const dueDate = c.dueAfterDays
        ? new Date(Date.UTC(L.year, L.month - 1, L.dom) + c.dueAfterDays * 86_400_000)
            .toISOString()
            .slice(0, 10)
        : L.ymd;
      // Global pause skips everything in-window; chore-level pausing is the
      // `paused` label (already filtered out in buildDefs); user pauses are
      // handled at assignment time.
      if (pausesOn(pauses, dueDate).some((p) => p.scope === "global")) continue;
      const key = `${c.teamId}::${c.title}@${dueDate}`;
      correctKeys.add(key);
      if (existing.has(key)) continue;
      existing.add(key);
      plan.push({ c, dueDate });
    }
  }

  // RECONCILE: a template whose schedule changed (e.g. moved Thu -> Fri) leaves
  // its old-day chore orphaned. Archive future, not-yet-started, in-window
  // copies whose title still has a template but whose due date the current
  // schedule no longer produces. Past-due and in-progress copies are left alone.
  const titlesWithDef = new Set(defs.filter((c) => c.teamId).map((c) => `${c.teamId}::${c.title}`));
  // Accumulating chores (rarer than weekly) can carry off-schedule catch-up
  // make-ups — never reconcile those titles. Reconcile targets weekly chores.
  const accumulatingTitles = new Set(
    defs.filter((c) => c.teamId && accumulates(c)).map((c) => `${c.teamId}::${c.title}`),
  );
  // Rolling instances are never in `correctKeys` — nothing plans them — so
  // without this the reconcile pass would read every one of them as a stale
  // copy left behind by a schedule change and archive it the next morning.
  const rollingTitles = new Set(
    defs.filter((c) => c.teamId && c.rolling).map((c) => `${c.teamId}::${c.title}`),
  );
  // A template that just got the `paused` label drops out of generation; its
  // already-materialized future, not-yet-started copies must be retracted too.
  const pausedTitles = await pausedTemplateTitles(env);
  const toReconcile = [];
  for (const teamId of teamIds) {
    for (const n of ctx.spawned[teamId]) {
      if (!n.dueDate || n.dueDate < todayYmd || n.dueDate > horizonEnd) continue;
      if (!isOpen(n) || n.state?.type === "started") continue;
      const key = `${teamId}::${n.title}`;
      if (pausedTitles.has(key)) { toReconcile.push(n.id); continue; } // template now paused
      if (!titlesWithDef.has(key)) continue; // no template -> leave it
      if (accumulatingTitles.has(key)) continue; // may be a make-up
      if (rollingTitles.has(key)) continue; // scheduled from completion, not the calendar
      // A due date moved by hand in Linear is tagged `snoozed` by the webhook.
      // Such a chore sits on a date
      // its template never generates, which is indistinguishable from a stale
      // copy left behind by a schedule change — so without this marker the next
      // reconcile archives the very thing someone just asked to postpone.
      if ((n.labels?.nodes || []).some((l) => (l.name || "").toLowerCase() === "snoozed")) continue;
      if (!correctKeys.has(`${teamId}::${n.title}@${n.dueDate}`)) toReconcile.push(n.id);
    }
  }

  // CLEANUP (replace policy): archive open copies whose due date is past, so
  // frequent missed occurrences don't pile up. Skipped on an on-demand mid-week
  // sync so a not-yet-done chore from earlier in the week isn't swept away.
  //
  // Only chores whose policy resolves to `replace` are swept — by default that's
  // weekly-or-more-frequent ones (see defaultOnMiss). Anything rarer is left
  // standing as overdue until it's actually completed.
  // How late a `replace` chore must be before it's swept. This is what makes a
  // DAILY run safe: the old rule ("past due at all") only worked because it ran
  // on Mondays alone, which also made grace depend on the weekday — a Sunday
  // chore got ~1 day and a Monday chore got 7. An explicit threshold gives every
  // chore the same window no matter when the sweep happens to run.
  const sweepGrace = Math.max(0, parseInt(env.SWEEP_GRACE_DAYS ?? "7", 10) || 0);
  const ymdUTC = (s) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  const daysLate = (ymd) => Math.round((ymdUTC(todayYmd) - ymdUTC(ymd)) / 86_400_000);

  const toArchive = [];
  // Who let each swept chore go past due. Rotation would otherwise hand the next
  // occurrence to the *other* person — so missing a chore rotated it away from
  // you, which quietly rewards letting it slip. Instead the next instance goes
  // back to whoever dropped it (see `debtTarget` below). Keyed by title; if
  // several copies of one chore were swept, the most recent owner carries it.
  const sweptOwner = {};
  if (!opts.skipCleanup) {
    for (const teamId of teamIds) {
      for (const n of ctx.spawned[teamId]) {
        if (!n.dueDate || n.dueDate >= todayYmd || !isOpen(n)) continue;
        const c = defs.find((x) => x.teamId === teamId && x.title === n.title);
        if (!c || (c.onExisting || defaultOnMiss(c)) !== "replace") continue;
        // Nothing rolling is swept. Archiving it would destroy the only record
        // of the cycle AND leave the title with no live instance, so the next
        // one would be scheduled from a completion that never happened. Being
        // overdue is how a rolling chore is supposed to look; `cost-a-cycle` is
        // the consequence, not an archive.
        if (c.rolling) continue;
        // A template's own window EXTENDS the global sweep window and never
        // shortens it: archiving a chore the digest is still presenting as "not
        // yet late" would be two surfaces contradicting each other. The +1 is
        // because the digest counts through day N inclusive while the sweep
        // fires AT its threshold, so a bare max() would archive on the last
        // usable day.
        //
        // A `days: rhythm` chore is judged at the end of its week, so its
        // effective window grows as the week runs out — the same `toPeriodEnd`
        // rule windowByTitle hands to the digest.
        const ownWindow = Math.max(
          c.graceDays || 0,
          judgedAtPeriodEnd(c) ? daysToWeekEnd(n.dueDate) : 0,
        );
        const grace = Math.max(sweepGrace, ownWindow + 1);
        if (daysLate(n.dueDate) < grace) continue; // still inside the window
        toArchive.push(n.id);
        // Pinned / per-weekday / `opposite:` chores already have their owner
        // decided, so there's nothing for rotation to hand away.
        if (!n.assignee?.id || c.assigneeId || c.opposite || c.same || c.assignDays) continue;
        const key = `${teamId}::${n.title}`;
        if (!sweptOwner[key] || n.dueDate > sweptOwner[key].dueDate) {
          sweptOwner[key] = { id: n.assignee.id, dueDate: n.dueDate };
        }
      }
    }
  }

  // Where each swept chore's "debt" lands: the single earliest upcoming instance
  // of that title. It may be one this run is about to create, OR one that was
  // materialized on an earlier run — with a two-week horizon the next weekly
  // occurrence usually already exists, so handling only the create path would
  // miss most cases. Existing copies are reassigned after the archives run.
  const removing = new Set([...toArchive, ...toReconcile]);
  const debtTarget = {}; // key -> { kind: "plan", entry } | { kind: "existing", node }
  for (const key of Object.keys(sweptOwner)) {
    const [teamId, title] = [key.slice(0, key.indexOf("::")), key.slice(key.indexOf("::") + 2)];
    let best = null;
    for (const n of ctx.spawned[teamId] || []) {
      if (n.title !== title || !n.dueDate || n.dueDate < todayYmd) continue;
      if (!isOpen(n) || n.state?.type === "started" || removing.has(n.id)) continue;
      if (!best || n.dueDate < best.node.dueDate) best = { kind: "existing", node: n };
    }
    // `plan` is built in ascending date order, so the first match is earliest.
    const planned = plan.find((e) => e.c.teamId === teamId && e.c.title === title);
    if (planned && (!best || planned.dueDate < best.node.dueDate)) {
      best = { kind: "plan", entry: planned };
    }
    if (best) debtTarget[key] = best;
  }

  // Rotation members available on a given day (paused users dropped).
  const allowedOn = (ymd) => {
    const out = pausedUserIdsOn(ymd);
    return rotation.filter((id) => !out.includes(id));
  };

  // Per-member weights (e.g. Alex 60 / Kristal 40) — the balancer compares
  // weighted load (minutes / weight) so the higher-weight member carries more.
  const resolveWeight = await getWeightResolver(env);
  const nameOf = (id) => {
    const u = users.find((x) => x.id === id);
    return u?.displayName || u?.name || "";
  };

  // ASSIGN per occurrence. **Rotation is the primary rule**: each chore title
  // alternates owner every occurrence, so nobody gets the same chore two cycles
  // running. Weighted-effort load balancing is kept, but demoted to a tiebreak —
  // it only decides titles with no rotation history (a brand-new chore). Pin a
  // chore to one person by putting an explicit assignee on its template.
  if (rotation.length >= 2 && plan.length) {
    const [A, B] = rotation;
    const wt = { [A]: resolveWeight(nameOf(A)), [B]: resolveWeight(nameOf(B)) };
    // Balance by effort-adjusted minutes (time × effort multiplier), so a long
    // chore counts more than a short one and a hard chore more than an easy one.
    // Unestimated chores use DEFAULT_EST_MIN -> ≈count-balancing.
    const counts = { [A]: 0, [B]: 0 };
    const weightOf = (c) => (c ? choreCost(c.estimate, c.effort) : DEFAULT_EST_MIN);
    // Whoever has the lower weighted load (minutes / member-weight) goes next.
    const lower = () => (counts[A] / wt[A] <= counts[B] / wt[B] ? A : B);
    for (const teamId of teamIds) {
      for (const n of ctx.spawned[teamId]) {
        if (!isOpen(n) || !n.dueDate || n.dueDate < todayYmd || n.dueDate > horizonEnd) continue;
        const id = n.assignee?.id;
        if (id in counts) counts[id] += weightOf(defs.find((x) => x.teamId === teamId && x.title === n.title));
      }
    }
    const bump = (id, w) => {
      if (id in counts) counts[id] += w;
    };

    // Who held each title most recently — the state rotation turns on. Seeded by
    // *latest due date* among materialized copies (schedule order is what the
    // household perceives), falling back to creation-order history for titles
    // with no live copy. Crucially it's updated as the plan is assigned, so a
    // multi-week fill alternates across its own occurrences instead of reading
    // one stale pre-run snapshot for every day in the horizon.
    const liveLast = {};
    const lastDue = {};
    for (const teamId of teamIds) {
      for (const [title, id] of Object.entries(ctx.lastByTitle[teamId] || {})) {
        if (id) liveLast[`${teamId}::${title}`] = id;
      }
      for (const n of ctx.spawned[teamId]) {
        if (!n.dueDate || !n.assignee?.id) continue;
        const key = `${teamId}::${n.title}`;
        if (lastDue[key] && n.dueDate <= lastDue[key]) continue;
        lastDue[key] = n.dueDate;
        liveLast[key] = n.assignee.id;
      }
    }
    const setLast = (c, id) => {
      liveLast[`${c.teamId}::${c.title}`] = id;
    };

    // `assign: monday=Kristal, friday=Alex` -> a per-weekday fixed owner, so one
    // template can split a chore across people by day instead of needing a
    // separate template each. Resolved here rather than at parse time because it
    // needs the workspace user list. A weekday that isn't listed returns null and
    // falls through to normal rotation.
    const ownerForDay = (c, ymd) => {
      if (!c.assignDays) return null;
      const dow = new Date(`${ymd}T12:00:00Z`).getUTCDay();
      const dayName = Object.keys(WEEKDAYS).find((k) => WEEKDAYS[k] === dow);
      const who = c.assignDays[dayName];
      return who ? nameToId(who) : null;
    };
    // A template-level assignee pins every occurrence and wins outright.
    const fixedOwnerOf = (e) => e.c.assigneeId || ownerForDay(e.c, e.dueDate);

    // Fixed-owner chores: skip if that owner is paused that day, else assign.
    for (const e of plan) {
      const owner = fixedOwnerOf(e);
      if (!owner) continue;
      if (pausedUserIdsOn(e.dueDate).includes(owner)) { e.skip = true; continue; }
      e.assignee = owner;
      bump(e.assignee, weightOf(e.c));
      setLast(e.c, e.assignee);
    }
    // Rotating chores: hand the title to whoever did NOT do it last time. Load
    // only breaks the tie when the title has no history. `plan` is built in
    // ascending date order, so a title's occurrences alternate down the horizon.
    for (const e of plan) {
      if (fixedOwnerOf(e) || e.c.opposite || e.c.same || e.skip) continue;
      const allowed = allowedOn(e.dueDate);
      if (!allowed.length) { e.skip = true; continue; } // everyone paused — skip
      // Owed from a sweep: this occurrence goes back to whoever let the last one
      // go past due, overriding the rotation turn. Skipped if they're paused
      // that day — the cover shouldn't inherit someone else's debt.
      const dKey = `${e.c.teamId}::${e.c.title}`;
      const debt = debtTarget[dKey];
      if (debt?.kind === "plan" && debt.entry === e && allowed.includes(sweptOwner[dKey].id)) {
        e.assignee = sweptOwner[dKey].id;
        bump(e.assignee, weightOf(e.c));
        setLast(e.c, e.assignee); // later occurrences rotate away from them as normal
        continue;
      }
      let cand;
      if (allowed.length === 1) {
        cand = allowed[0]; // the other person is paused — no choice
      } else {
        const last = liveLast[`${e.c.teamId}::${e.c.title}`];
        const other = last ? rotation.find((id) => id !== last) : null;
        // Rotate. If the person whose turn it is happens to be paused that day,
        // the other covers rather than the chore being skipped.
        cand = other && allowed.includes(other) ? other : last && allowed.includes(last) ? last : lower();
      }
      e.assignee = cand;
      bump(cand, weightOf(e.c));
      setLast(e.c, cand);
    }
    for (const e of plan) {
      if (!e.c.opposite || e.skip) continue;
      const allowed = allowedOn(e.dueDate);
      if (!allowed.length) { e.skip = true; continue; }
      // The partner may be in this run's plan, or may already have been
      // materialized by an earlier one — in which case it isn't in `plan` at
      // all. Only checking the plan meant the pairing silently degraded to
      // load-balancing whenever the two were generated on different days.
      const sibPlanned = plan.find(
        (x) => x.c.teamId === e.c.teamId && x.c.title === e.c.opposite && x.dueDate === e.dueDate,
      );
      const sibExisting = (ctx.spawned[e.c.teamId] || []).find(
        (n) => n.title === e.c.opposite && n.dueDate === e.dueDate && n.assignee?.id,
      );
      const sib = sibPlanned?.assignee != null
        ? sibPlanned
        : sibExisting
          ? { assignee: sibExisting.assignee.id }
          : sibPlanned;
      let cand;
      if (sib?.assignee != null) {
        const other = rotation.find((id) => id !== sib.assignee);
        cand = allowed.includes(other) ? other : allowed[0];
      } else {
        cand = allowed.length === 1 ? allowed[0] : lower();
      }
      e.assignee = cand;
      bump(cand, weightOf(e.c));
      setLast(e.c, cand);
    }
    // `same:` — travel WITH the named chore instead of away from it. Runs after
    // the opposite pass so a follow-on can track a partner that is itself paired.
    for (const e of plan) {
      if (!e.c.same || e.skip) continue;
      const allowed = allowedOn(e.dueDate);
      if (!allowed.length) { e.skip = true; continue; }
      // Same lookup shape as `opposite:`: the partner may be in this run's plan
      // or already materialized by an earlier one.
      const sibPlanned = plan.find(
        (x) => x.c.teamId === e.c.teamId && x.c.title === e.c.same && x.dueDate === e.dueDate,
      );
      const sibExisting = (ctx.spawned[e.c.teamId] || []).find(
        (n) => n.title === e.c.same && n.dueDate === e.dueDate && n.assignee?.id,
      );
      const sibOwner =
        sibPlanned?.assignee != null ? sibPlanned.assignee : sibExisting?.assignee?.id ?? null;
      // If the partner is paused that day the pairing cannot hold, so fall back
      // to load rather than assigning someone who is away.
      const cand =
        sibOwner != null && allowed.includes(sibOwner)
          ? sibOwner
          : allowed.length === 1
            ? allowed[0]
            : lower();
      e.assignee = cand;
      bump(cand, weightOf(e.c));
      setLast(e.c, cand);
    }
  } else {
    // No rotation: keep fixed owners (template-level and per-weekday `assign:`),
    // but skip a fixed chore whose owner is paused.
    const dayOwner = (c, ymd) => {
      if (!c.assignDays) return null;
      const dow = new Date(`${ymd}T12:00:00Z`).getUTCDay();
      const dayName = Object.keys(WEEKDAYS).find((k) => WEEKDAYS[k] === dow);
      return c.assignDays[dayName] ? nameToId(c.assignDays[dayName]) : null;
    };
    for (const e of plan) {
      const owner = e.c.assigneeId || dayOwner(e.c, e.dueDate);
      if (owner && pausedUserIdsOn(e.dueDate).includes(owner)) { e.skip = true; continue; }
      e.assignee = owner;
    }
  }

  // EXECUTE. Cap creates per invocation to stay under the Worker 50-subrequest
  // limit — matters only for a one-time large-horizon fill; normal weekly runs
  // create far fewer. Leftover occurrences fill in on the next run (dedup-safe).
  const archives = [...toArchive, ...toReconcile];
  const maxCreates = Math.max(1, parseInt(env.GEN_MAX_CREATES || "40", 10) || 40);
  const budget = Math.max(0, maxCreates - archives.length);
  // Archiving an occurrence must hand its claim back. Reconcile archives a
  // chore whose template moved it off that day — and a template can move back,
  // or a sweep can clear a date the schedule still produces. A claim that
  // outlives the occurrence it stood for would make that date unfillable, and
  // the gap would be silent: generation would log nothing and create nothing.
  const claimOf = (id) => {
    for (const teamId of teamIds) {
      const n = (ctx.spawned[teamId] || []).find((x) => x.id === id);
      if (n?.dueDate) return `${teamId}::${n.title}@${n.dueDate}`;
    }
    return null;
  };
  for (const id of archives) {
    const key = claimOf(id);
    await archiveIssue(env, id);
    if (key) await releaseCreateClaim(env, key);
  }


  // REPAIR `opposite:` PAIRS.
  //
  // The pairing is decided once, when the chore is generated. Anything that
  // moves either side afterwards — a claim, a take-over, pause cover, the
  // sweep-debt rule, or an edit straight in Linear — leaves both chores on the
  // same person with nothing to notice. Both halves then land on one of us on
  // the same day, which is exactly what the pairing exists to prevent.
  //
  // So re-check it every run rather than trusting the decision made at
  // creation. Only the `opposite:` side moves; its partner is left alone, so
  // this can't fight with whatever deliberately set the partner.
  let repaired = 0;
  if (rotation.length >= 2) {
    const [A, B] = rotation;
    for (const c of defs) {
      if (!c.opposite || !c.teamId) continue;
      const mine = (ctx.spawned[c.teamId] || []).filter(
        (n) =>
          n.title === c.title &&
          n.dueDate &&
          n.dueDate >= todayYmd &&
          isOpen(n) &&
          n.state?.type !== "started" &&
          n.assignee?.id,
      );
      for (const n of mine) {
        const partner = (ctx.spawned[c.teamId] || []).find(
          (x) => x.title === c.opposite && x.dueDate === n.dueDate && x.assignee?.id,
        );
        if (!partner || partner.assignee.id !== n.assignee.id) continue; // already split
        // Someone chose this. Taking on both halves of a pair is a legitimate
        // thing to do, so a deliberate claim on either side wins over the
        // automatic re-split.
        const claimedEither = [n, partner].some((x) =>
          (x.labels?.nodes || []).some((l) => (l.name || "").toLowerCase() === "claimed"),
        );
        if (claimedEither) continue;
        const other = [A, B].find((id) => id !== partner.assignee.id);
        if (!other) continue;
        if (pausedUserIdsOn(n.dueDate).includes(other)) continue; // they're away; leave it
        const r = await assignIssue(env, n.id, other).catch(() => null);
        if (r?.success) {
          repaired++;
          console.log(`Re-split ${c.title} on ${n.dueDate}: both were on the same person.`);
        }
      }
    }
  }

  // RE-MATCH `same:` PAIRS.
  //
  // Mirror of the re-split above, for the same reason: the pairing is decided
  // when the chore is generated, and a claim, take-over, pause cover or an edit
  // in Linear afterwards splits the two with nothing to notice. A follow-on
  // chore sitting on the wrong person is the whole thing `same:` exists to
  // prevent. Only the `same:` side moves; its partner is left alone.
  let rematched = 0;
  for (const c of defs) {
    if (!c.same || !c.teamId) continue;
    const mine = (ctx.spawned[c.teamId] || []).filter(
      (n) =>
        n.title === c.title &&
        n.dueDate &&
        n.dueDate >= todayYmd &&
        isOpen(n) &&
        n.state?.type !== "started" &&
        n.assignee?.id,
    );
    for (const n of mine) {
      const partner = (ctx.spawned[c.teamId] || []).find(
        (x) => x.title === c.same && x.dueDate === n.dueDate && x.assignee?.id,
      );
      if (!partner || partner.assignee.id === n.assignee.id) continue; // already matched
      // A deliberate claim on either side wins over the automatic re-match,
      // exactly as it does for `opposite:`.
      const claimedEither = [n, partner].some((x) =>
        (x.labels?.nodes || []).some((l) => (l.name || "").toLowerCase() === "claimed"),
      );
      if (claimedEither) continue;
      if (pausedUserIdsOn(n.dueDate).includes(partner.assignee.id)) continue; // they're away
      const r = await assignIssue(env, n.id, partner.assignee.id).catch(() => null);
      if (r?.success) {
        rematched++;
        console.log(`Re-matched ${c.title} on ${n.dueDate} to follow ${c.same}.`);
      }
    }
  }

  // Hand each swept chore's debt to the already-materialized next instance (the
  // create path is handled at assignment time). Only moves a chore that isn't
  // already theirs, and never onto a day its new owner is paused.
  let reassignedDebt = 0;
  for (const [key, target] of Object.entries(debtTarget)) {
    if (target.kind !== "existing") continue;
    const owner = sweptOwner[key].id;
    const n = target.node;
    if (n.assignee?.id === owner) continue;
    if (pausedUserIdsOn(n.dueDate).includes(owner)) continue;
    const r = await assignIssue(env, n.id, owner);
    if (r?.success) {
      reassignedDebt++;
      console.log(`Reassigned ${n.title} due ${n.dueDate} to the person who let the last one slip.`);
    }
  }
  const toCreate = plan.filter((e) => !e.skip);
  let created = 0;
  let capped = false;
  for (const e of toCreate) {
    if (created >= budget) { capped = true; break; }
    // Dedup-by-read is not enough. Reading the existing occurrences into a Set
    // and then creating leaves a window in which a second concurrent run has
    // read the same Set and also creates — which is where CHO-584/585,
    // CHO-586/588 and CHO-587/589 came from, three duplicate pairs within 1.5
    // seconds, because a template edit fires `runWeek` from the webhook while
    // the cron's run is still in flight. The claim is atomic and free (D1 is a
    // binding, not a subrequest), so it closes the window the Set cannot.
    const claimKey = `${e.c.teamId}::${e.c.title}@${e.dueDate}`;
    if (!(await claimCreate(env, claimKey))) {
      console.log(`Skipped ${e.c.title} due ${e.dueDate}: another run claimed it.`);
      continue;
    }
    const result = await createIssue(env, {
      teamId: e.c.teamId,
      title: e.c.title,
      description: withTemplateLink(e.c.description, e.c.templateUrl),
      dueDate: e.dueDate,
      labelIds: e.c.labelIds,
      assigneeId: e.assignee,
      stateId: ctx.todoStates[e.c.teamId],
      projectId,
    });
    if (result?.success) {
      created++;
      console.log(`Created recurring chore: ${e.c.title} (${result.issue?.identifier}) due ${e.dueDate}`);
    } else {
      // Hand the claim back, or a transient Linear failure would wedge that
      // (title, date) shut forever — the next run would skip it as claimed.
      await releaseCreateClaim(env, claimKey);
    }
  }
  // Idempotent: existing occurrences are skipped, so re-runs only fill in gaps.
  // `moved` = chores archived because their template's schedule no longer
  // produces that day; `archived` = past-due cleanup; `remaining`/`capped` flag
  // a partial fill (hit the per-run create cap — run again to finish).
  const remaining = toCreate.length - created;
  return {
    created,
    repairedPairs: repaired,
    rematchedPairs: rematched,
    archived: toArchive.length,
    moved: toReconcile.length,
    // How many swept chores were handed back to whoever let them slip (existing
    // copies only; ones assigned at creation time are counted in `created`).
    reassignedDebt,
    remaining,
    capped,
  };
}

// Re-balance already-materialized chores after a weight change. Reassigns
// future, not-yet-started, rotating chores (no fixed owner, no `opposite:`
// coupling) across the horizon to match the current weights. Fixed-owner,
// opposite, started, and past-due chores are left untouched; a paused user is
// never assigned on a day they're out. Bounded by GEN_MAX_CREATES per run.
export async function rebalanceWindow(env) {
  const users = await getUsers(env);
  let rotation = [];
  if (env.ROTATION_MEMBERS) {
    rotation = matchMembers(env.ROTATION_MEMBERS, users);
    if (rotation.length < 2) rotation = [];
  }
  if (rotation.length < 2) return { reassigned: 0 };
  const [A, B] = rotation;
  const resolveWeight = await getWeightResolver(env);
  const nameOf = (id) => {
    const u = users.find((x) => x.id === id);
    return u?.displayName || u?.name || "";
  };
  const wt = { [A]: resolveWeight(nameOf(A)) || 50, [B]: resolveWeight(nameOf(B)) || 50 };

  const defs = await buildDefs(env);
  const teamId = await getTeamId(env, choresTeam(env));
  const byTitle = {};
  for (const c of defs) if (c.teamId === teamId) byTitle[c.title] = c;
  const pinnedTitles = new Set(
    defs.filter((c) => c.teamId === teamId && (c.assigneeId || c.opposite || c.same || c.assignDays)).map((c) => c.title),
  );

  // User pauses drop a member from rotation on their days.
  const pauses = await getActivePauses(env);
  const nameToId = (name) => {
    const want = (name || "").toLowerCase();
    return users.find((x) => [x.displayName, x.name].some((n) => (n || "").toLowerCase().includes(want)))?.id || null;
  };
  const userPauses = pauses
    .filter((p) => p.scope === "user")
    .map((p) => ({ ...p, userId: nameToId(p.target) }))
    .filter((p) => p.userId);
  const pausedOn = (ymd) => userPauses.filter((p) => ymd >= p.start_date && ymd <= p.end_date).map((p) => p.userId);

  const today = localDate(new Date()).ymd;
  const horizonDays = Math.max(1, parseInt(env.GEN_HORIZON_DAYS || "7", 10) || 7);
  const horizonEnd = localDate(new Date(Date.now() + (horizonDays - 1) * 86_400_000)).ymd;
  const cost = (title) => {
    const c = byTitle[title];
    return c ? choreCost(c.estimate, c.effort) : DEFAULT_EST_MIN;
  };

  const spawned = await fetchSpawned(env, teamId, choresProject(env));
  const counts = { [A]: 0, [B]: 0 };
  const movable = [];
  for (const n of spawned) {
    if (!n.dueDate || n.dueDate < today || n.dueDate > horizonEnd) continue;
    if (["completed", "canceled"].includes(n.state?.type) || n.state?.type === "started") continue;
    const c = byTitle[n.title];
    if (!c) continue; // no active template (paused/deleted/ad-hoc) -> leave
    // Pinning is decided across ALL templates for the title, not just the one
    // `byTitle` happened to keep: a per-weekday split is several templates
    // sharing a title, and only some of them carry the assignee.
    if (pinnedTitles.has(n.title)) {
      // Locked to a person/pairing: count its load but don't move it.
      if (n.assignee?.id && n.assignee.id in counts) counts[n.assignee.id] += cost(n.title);
      continue;
    }
    movable.push(n);
  }
  movable.sort((a, b) => (a.dueDate || "").localeCompare(b.dueDate || ""));

  const cap = Math.max(1, parseInt(env.GEN_MAX_CREATES || "40", 10) || 40);
  let reassigned = 0;
  for (const n of movable) {
    const out = pausedOn(n.dueDate);
    const allowed = [A, B].filter((id) => !out.includes(id));
    if (!allowed.length) continue;
    let target;
    if (allowed.length === 1) target = allowed[0];
    else {
      const la = counts[A] / wt[A];
      const lb = counts[B] / wt[B];
      // On a tie keep the current owner to avoid pointless reassignment churn.
      target = la < lb ? A : lb < la ? B : allowed.includes(n.assignee?.id) ? n.assignee.id : A;
    }
    counts[target] += cost(n.title);
    if (n.assignee?.id !== target) {
      if (reassigned >= cap) break;
      const res = await assignIssue(env, n.id, target);
      if (res?.success) reassigned++;
    }
  }
  return { reassigned };
}

// Re-rotate already-materialized chores so each title alternates owner again.
// Generation dedups by (team, title, due date), so occurrences created before
// rotation-first assignment landed keep whatever owner they were given — a
// balancer-era window can hold the same person on a chore many cycles running,
// and nothing fixes it on its own. This walks each title's future copies in due
// order and alternates them.
//
// Deliberately NOT bounded by GEN_HORIZON_DAYS: the copies needing repair were
// materialized under a longer horizon and sit past the current window's end.
// Only future, not-yet-started, rotating chores move (fixed-owner, `opposite:`,
// started, and past-due copies are left alone), and a paused user is never
// given a day they're out. Bounded by GEN_MAX_CREATES per run.
export async function reshuffleWindow(env) {
  const users = await getUsers(env);
  let rotation = [];
  if (env.ROTATION_MEMBERS) {
    rotation = matchMembers(env.ROTATION_MEMBERS, users);
    if (rotation.length < 2) rotation = [];
  }
  if (rotation.length < 2) return { reassigned: 0, considered: 0, capped: false };

  const defs = await buildDefs(env);
  const teamId = await getTeamId(env, choresTeam(env));
  const byTitle = {};
  for (const c of defs) if (c.teamId === teamId) byTitle[c.title] = c;
  // A title can legitimately have SEVERAL templates — that's how a per-weekday
  // split is expressed (e.g. "Cook Dinner" monday+wednesday -> one person,
  // friday -> the other, each with its own fixed assignee). `byTitle` keeps only
  // the last one, so decide "is this title hand-assigned?" across *all* defs:
  // if any template for the title pins an owner or pairs via `opposite:`, the
  // whole title is hand-managed and rotation must not touch it.
  const pinnedTitles = new Set(
    defs.filter((c) => c.teamId === teamId && (c.assigneeId || c.opposite || c.same || c.assignDays)).map((c) => c.title),
  );

  const pauses = await getActivePauses(env);
  const nameToId = (name) => {
    const want = (name || "").toLowerCase();
    return users.find((x) => [x.displayName, x.name].some((n) => (n || "").toLowerCase().includes(want)))?.id || null;
  };
  const userPauses = pauses
    .filter((p) => p.scope === "user")
    .map((p) => ({ ...p, userId: nameToId(p.target) }))
    .filter((p) => p.userId);
  const pausedOn = (ymd) => userPauses.filter((p) => ymd >= p.start_date && ymd <= p.end_date).map((p) => p.userId);

  const today = localDate(new Date()).ymd;
  const spawned = await fetchSpawned(env, teamId, choresProject(env));

  // Seed each title's rotation position from the most recent copy that already
  // happened, so the first future occurrence alternates off real history rather
  // than restarting the cycle arbitrarily.
  const last = {};
  const lastDue = {};
  const future = {};
  for (const n of spawned) {
    if (!n.dueDate) continue;
    const c = byTitle[n.title];
    if (!c || pinnedTitles.has(n.title)) continue; // no template, or hand-assigned -> never move
    if (n.dueDate < today) {
      if (!n.assignee?.id) continue;
      if (lastDue[n.title] && n.dueDate <= lastDue[n.title]) continue;
      lastDue[n.title] = n.dueDate;
      last[n.title] = n.assignee.id;
      continue;
    }
    if (["completed", "canceled", "started"].includes(n.state?.type)) continue;
    (future[n.title] ||= []).push(n);
  }

  const cap = Math.max(1, parseInt(env.GEN_MAX_CREATES || "40", 10) || 40);
  let reassigned = 0;
  let considered = 0;
  let capped = false;
  for (const [title, list] of Object.entries(future)) {
    list.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    for (const n of list) {
      considered++;
      const out = pausedOn(n.dueDate);
      const allowed = rotation.filter((id) => !out.includes(id));
      if (!allowed.length) continue;
      const prev = last[title];
      const other = prev ? rotation.find((id) => id !== prev) : null;
      // Rotate; if whoever's turn it is is paused that day, the other covers.
      const target =
        allowed.length === 1
          ? allowed[0]
          : other && allowed.includes(other)
            ? other
            : prev && allowed.includes(prev)
              ? prev
              : allowed.includes(n.assignee?.id)
                ? n.assignee.id // no history at all — leave it put rather than churn
                : allowed[0];
      last[title] = target;
      if (n.assignee?.id === target) continue;
      if (reassigned >= cap) { capped = true; break; }
      const res = await assignIssue(env, n.id, target);
      if (res?.success) reassigned++;
    }
    if (capped) break;
  }
  return { reassigned, considered, capped };
}

// A user pause means "the other person covers." Reassign the paused user's
// open chores in the window to a covering rotation member — reassign in place,
// never delete/recreate. Returns how many were handed over.
export async function coverUserPause(env, { userId, from, to }) {
  const users = await getUsers(env);
  const rotation = env.ROTATION_MEMBERS ? matchMembers(env.ROTATION_MEMBERS, users) : [];
  const covers = rotation.filter((id) => id !== userId);
  if (!covers.length) return 0;
  const cover = covers[0]; // 2-person household: the other member
  const teamId = await getTeamId(env, choresTeam(env));
  if (!teamId) return 0;
  const spawned = await fetchSpawned(env, teamId, choresProject(env));
  const cap = Math.max(1, parseInt(env.GEN_MAX_CREATES || "40", 10) || 40);
  let reassigned = 0;
  for (const n of spawned) {
    if (n.assignee?.id !== userId) continue;
    if (!n.dueDate || n.dueDate < from || n.dueDate > to) continue;
    if (["completed", "canceled"].includes(n.state?.type)) continue;
    if (reassigned >= cap) break;
    const res = await assignIssue(env, n.id, cover);
    if (res?.success) reassigned++;
  }
  return reassigned;
}

const ymdAdd1 = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};

// Only monthly-and-rarer chores accumulate across a pause; anything more
// frequent (daily through semi-monthly) is forgiven — missing one is no big deal
// and they'll come due again soon enough.
// Which chores are *forgiven* when missed. Only things that come round weekly
// or more often: the next occurrence is close enough that archiving the overdue
// copy loses nothing. Everything rarer is left standing until it's actually
// done — forgiving a monthly or annual chore means skipping a whole cycle, and
// "wiped without being done" is never what you want for those.
//
// This is the DEFAULT only; an explicit `skip` / `replace` / `always` label on
// the template still wins, so any single chore can opt out either way.
const SWEEP_CADENCE = new Set(["daily", "weekly"]);
export function defaultOnMiss(c) {
  if (SWEEP_CADENCE.has(c?.cadence)) return "replace";
  // `every: Nd` / `every: Nw` — a period of a week or less counts as weekly-or-
  // more-frequent. Month intervals never do.
  if (c?.cadence === "interval" && c.intervalDays && c.intervalDays <= 7) return "replace";
  return "skip";
}

// Titles of chores that come round weekly or more often. The digest's "coming
// up" preview hides these: listing Cook Dinner for Wed/Fri/Mon tells you
// nothing you don't already know, and it buries the rare work the preview
// exists for. Keyed on the same cadence threshold as defaultOnMiss — note it
// uses the CADENCE, not the miss policy, so an explicit `on-miss` label on a
// weekly chore doesn't accidentally promote it into the preview.
//
// The digest renders GENERATED chores, and stripDescription deliberately keeps
// directives out of the spawned copy, so the grace has to be looked up from the
// template at render time. Same approach as frequentChoreTitles below, which
// already does this for the upcoming filter.
//
// On failure this returns an empty map, which means every chore reverts to
// being called past due the day after it is due — noisier, never wrong.
// The household as Linear NAMES, resolved through the same matcher rotation
// uses. ROTATION_MEMBERS may hold names, displayNames or emails, so splitting
// the raw string is not enough — the digest groups by `assignee.name`, and a
// list of emails would never match it. Resolving through getUsers guarantees
// both sides come from Linear's `name` field.
export async function rotationMemberNames(env) {
  if (!env.ROTATION_MEMBERS) return [];
  try {
    const users = await getUsers(env);
    const ids = matchMembers(env.ROTATION_MEMBERS, users);
    return ids
      .map((id) => users.find((u) => u.id === id))
      .filter(Boolean)
      .map((u) => u.name || u.displayName)
      .filter(Boolean);
  } catch (e) {
    console.error("rotationMemberNames failed (shared chores stay unassigned):", e.message);
    return [];
  }
}

// title -> window spec, consumed through `windowDaysFor` in ./window.js.
//
// `toPeriodEnd` is set for any chore that runs more than once per week. Those
// have a 2-day gap between occurrences, so a fixed window can never exceed 1
// day and every day-shift reads as lateness. Their real requirement is "three
// dinners this week", so the deadline is the end of the week.
// Judged at the end of its period rather than on its day. Both the window
// calculation and the sweep need this, and they MUST agree: if the digest keeps
// a chore visible until the end of the week but the sweep archives it on day 2,
// the two surfaces contradict each other on screen.
//
// Reads the template's DECLARATION (`days: rhythm`). It used to infer this from
// "has more than one weekday", which was wrong for `Prep for Cooper`
// (Sun/Tue/Fri are the robot's run days, not a spread I chose) — that chore got
// a window running to Sunday, so a Tuesday prep counted as fine until the
// weekend even though the robot had already run. See ./rolling.js.
export const judgedAtPeriodEnd = (c) =>
  c?.dayMode === "rhythm" && ["weekly", "biweekly", "triweekly"].includes(c?.cadence);

// Titles whose template names actual WEEKDAYS — "weekly on Sun/Tue/Fri", "every
// other Sat". For these the day of the week is the requirement, so the surfaces
// print it: with three Prep for Coopers queued, "Tue Dec 8" and "Fri Dec 11"
// are telling apart, where two bare dates are not.
//
// Deliberately NOT keyed on dayMode. `dayMode` defaults to "required" for
// everything that is not explicitly `rhythm`, so it would stamp a weekday on
// monthly chores (due on the 1st, whatever day that is) and on rolling ones
// (due N days after you last did it) — implying Thursday matters to Mop when
// nothing about Mop cares. Weekday labels are the honest signal.
// Titles that are scheduled from the last completion. Surfaces use this to
// decide what a chore may be DONE TO: a rolling chore cannot be cancelled,
// because cancelling never moves its clock, so the generator just recreates it
// the next morning on the same date. Finish it late, or hand it over.
export async function rollingTitles(env) {
  const out = new Set();
  try {
    for (const c of await buildDefs(env)) {
      if (c.rolling) out.add((c.title || "").trim().toLowerCase());
    }
  } catch (e) {
    console.error("rollingTitles failed (cancel guard inactive):", e.message);
  }
  return out;
}

export async function weekdayTitles(env) {
  const out = new Set();
  try {
    for (const c of await buildDefs(env)) {
      if (c.days?.length) out.add((c.title || "").trim().toLowerCase());
    }
  } catch (e) {
    console.error("weekdayTitles failed (dates shown without weekdays):", e.message);
  }
  return out;
}

export async function windowByTitle(env) {
  const out = new Map();
  try {
    for (const c of await buildDefs(env)) {
      const multiPerWeek = judgedAtPeriodEnd(c);
      if (!c.graceDays && !multiPerWeek) continue;
      out.set((c.title || "").toLowerCase(), {
        days: c.graceDays || 0,
        toPeriodEnd: multiPerWeek,
      });
    }
  } catch (e) {
    console.error("windowByTitle failed (windows ignored, due date is the deadline):", e.message);
  }
  return out;
}

export async function frequentChoreTitles(env) {
  // Deliberately NOT reusing SWEEP_CADENCE: where the preview's boundary sits
  // is a presentation choice, and tying it to the miss policy would mean you
  // couldn't quiet the preview without also changing what gets swept. Add
  // "biweekly" to also hide every-other-week chores.
  const hide = new Set(
    (env.PREVIEW_HIDE_CADENCES || "daily,weekly")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const maxDays = parseInt(env.PREVIEW_HIDE_INTERVAL_DAYS || "7", 10) || 7;
  const out = new Set();
  try {
    for (const c of await buildDefs(env)) {
      const frequent =
        hide.has(c.cadence) ||
        (c.cadence === "interval" && c.intervalDays && c.intervalDays <= maxDays);
      if (frequent) out.add((c.title || "").toLowerCase());
    }
  } catch (e) {
    console.error("frequentChoreTitles failed (preview will show everything):", e.message);
  }
  return out;
}

const CATCHUP_CADENCE = new Set(["monthly", "bimonthly", "semi-annually", "annually"]);
// Monthly-or-rarer accumulate; that includes any month-interval (`every: Nm`)
// and day/week intervals of ~a month or longer (`every: 5w` etc.).
const accumulates = (c) =>
  CATCHUP_CADENCE.has(c.cadence) ||
  c.cadence === "month-interval" ||
  (c.cadence === "interval" && c.intervalDays >= 28);

// Create the "catch-up" make-ups owed after a (global) pause: for each
// accumulating template (cadence monthly or rarer) that had >=1 scheduled
// occurrence inside the pause window [start, min(end, returnDate)], create ONE
// chore due `returnDate` — assigned to its fixed owner if it has one, else
// unassigned & claimable. Idempotent (skips a title already due that day).
export async function createCatchups(env, { start, end, returnDate }) {
  const defs = (await buildDefs(env)).filter((c) => accumulates(c) && c.teamId);
  if (!defs.length) return { created: 0, titles: [] };

  const windowEnd = end && end < returnDate ? end : returnDate;
  if (windowEnd < start) return { created: 0, titles: [] };

  // Which catchup chores actually fell due while we were away.
  const owed = defs.filter((c) => {
    let cur = start;
    for (let guard = 0; cur <= windowEnd && guard < 400; guard++) {
      if (isDueToday(c, new Date(`${cur}T12:00:00Z`))) return true;
      cur = ymdAdd1(cur);
    }
    return false;
  });
  if (!owed.length) return { created: 0, titles: [] };

  const projectName = choresProject(env);
  const projectId = await getProjectId(env, projectName);

  // Dedup against open chores already due on the return date.
  const teamIds = [...new Set(owed.map((c) => c.teamId))];
  const existing = new Set();
  const todoStates = {};
  for (const teamId of teamIds) {
    todoStates[teamId] = await getTodoStateId(env, teamId);
    for (const n of await fetchSpawned(env, teamId, projectName)) {
      if (n.dueDate) existing.add(`${teamId}::${n.title}@${n.dueDate}`);
    }
  }

  const titles = [];
  const span = windowEnd === start ? start : `${start}–${windowEnd}`;
  for (const c of owed) {
    if (existing.has(`${c.teamId}::${c.title}@${returnDate}`)) continue;
    const res = await createIssue(env, {
      teamId: c.teamId,
      title: c.title,
      description: withTemplateLink(
        `🧺 Catch-up after the ${span} pause — this chore accumulates while paused, so it needs doing now.\n\n${c.description || ""}`.trim(),
        c.templateUrl,
      ),
      dueDate: returnDate,
      labelIds: c.labelIds,
      assigneeId: c.assigneeId, // fixed owner if the template has one, else unassigned
      stateId: todoStates[c.teamId],
      projectId,
    });
    if (res?.success) titles.push(c.title);
  }
  return { created: titles.length, titles };
}

// Monday housekeeping: any global pause that ended on its own (dated, now past,
// still active) gets its catch-ups created and is marked cleared so it won't
// fire again. Indefinite pauses are left for an explicit /chores resume.
export async function processExpiredPauses(env) {
  if (!env.DB) return { created: 0, titles: [] };
  const today = localDate(new Date()).ymd;
  const nowIso = new Date().toISOString();
  const titles = [];
  for (const p of await getActivePauses(env)) {
    if (p.scope !== "global" || p.end_date === "9999-12-31" || p.end_date >= today) continue;
    const r = await createCatchups(env, { start: p.start_date, end: p.end_date, returnDate: ymdAdd1(p.end_date) });
    titles.push(...r.titles);
    await markPauseCleared(env, p.id, nowIso, "expired");
  }
  return { created: titles.length, titles };
}

// "2026-09-01" -> "Sep 1, 2026"
function formatDate(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${MON_ABBR[m - 1]} ${d}, ${y}`;
}

// Human-readable cadence from a parsed chore config.
export function describeSchedule(c) {
  const est = c.estimate ? ` · ~${c.estimate}m` : "";
  const eff = c.effort ? ` · effort ${c.effort}/5` : "";
  const grace = c.graceDays ? ` · ${c.graceDays}-day grace` : "";
  const tail = est + eff + grace;
  if (c.anyday) {
    const per = c.cadence === "biweekly" ? "every other week" : c.cadence === "triweekly" ? "every 3 weeks" : "week";
    const n = c.count || 1;
    return (n === 1 ? `Any day, once a ${per === "week" ? "week" : per}` : `${n}× per ${per}, flexible days`) + tail;
  }
  return describeBase(c) + tail;
}

function describeBase(c) {
  const days = (c.days || []).map((d) => d.charAt(0).toUpperCase() + d.slice(1, 3)).join(", ");
  const dom = c.dom === "middle" ? "the 15th" : c.dom === "last" ? "the last day" : "the 1st";
  const months = (c.months || []).map((m) => MON_ABBR[m - 1]).join(", ");
  const inMonths = months ? ` (${months})` : "";
  // Only meaningful for the monthly family, which is also the only place
  // targetDayOfMonth is consulted.
  const wdOnly = c.weekdaysOnly ? ", weekdays only" : "";
  // Appended to any weekday-bearing cadence whose days are a chosen beat
  // rather than a requirement, so /describe and the template comment both say
  // which it is instead of leaving it to be inferred from the weekday list.
  const beat = c.dayMode === "rhythm" ? " (rhythm — judged at the end of the week)" : "";
  switch (c.cadence) {
    case "daily": return "Every day";
    // `every:` means ROLLING: the clock starts when the chore was last
    // completed, not on a calendar grid. `start:` keeps its other meaning —
    // first eligible date — so it is reported as a floor, not as the anchor.
    case "interval":
      return `Every ${c.intervalDays} days from last completion${c.start ? ` (not before ${c.start})` : ""}`;
    case "month-interval":
      return `Every ${c.intervalMonths} month${c.intervalMonths === 1 ? "" : "s"} from last completion${c.start ? ` (not before ${c.start})` : ""}`;
    case "weekly": return `Weekly on ${days || "—"}${beat}`;
    case "biweekly": return `Every other week on ${days || "—"}${beat}`;
    case "triweekly": return `Every 3 weeks on ${days || "—"}${beat}`;
    case "semi-monthly": return "Twice a month — the 1st & 15th";
    case "monthly": return `Monthly on ${dom}${wdOnly}`;
    case "bimonthly": return `Every other month on ${dom}${inMonths}${wdOnly}`;
    case "semi-annually": return `Twice a year on ${dom}${inMonths}${wdOnly}`;
    case "annually": return `Once a year on ${dom}${inMonths}${wdOnly}`;
    default: return "—";
  }
}

// Diagnostic: what the engine parses for the template matching `q` (by title).
export async function describeTemplate(env, q) {
  const project = recurringProject(env);
  const tpls = await fetchRecurringTemplates(env, project);
  const t = tpls.find((x) => x.title.toLowerCase().includes((q || "").toLowerCase()));
  if (!t) return { error: `no template matching "${q}"` };
  return summarizeTemplate(t);
}

// Every template in the Recurring project, grouped by miss policy. Answers
// "what actually survives being missed?" — which a per-title lookup can't,
// because a template whose next occurrence is past the generation horizon is
// never materialized and so never shows up in the calendar or the chore list.
export async function describeAllTemplates(env) {
  const project = recurringProject(env);
  const tpls = await fetchRecurringTemplates(env, project);
  const rows = tpls.map(summarizeTemplate).sort((a, b) => a.title.localeCompare(b.title));
  const brief = (r) => ({
    title: r.title,
    onMiss: r.onMiss,
    schedule: r.schedule,
    owner: r.fixedAssignee
      ? `pinned: ${r.fixedAssignee}`
      : r.assignDays
        ? `assign: ${Object.entries(r.assignDays).map(([d, w]) => `${d}=${w}`).join(", ")}`
        : r.opposite
          ? `opposite: ${r.opposite}`
          : r.same
            ? `same as: ${r.same}`
          : "rotates",
    nextDue: r.next?.[0] || null,
  });
  const survives = rows.filter((r) => !r.sweptWhenOverdue);
  const swept = rows.filter((r) => r.sweptWhenOverdue);
  return {
    total: rows.length,
    survivesWhenMissed: { count: survives.length, chores: survives.map(brief) },
    sweptWhenMissed: { count: swept.length, chores: swept.map(brief) },
  };
}

function summarizeTemplate(t) {
  const { config } = parseLabelConfig(t.labels?.nodes || []);
  const descCfg = parseDescriptionConfig(t.description);
  if ((descCfg.intervalDays || descCfg.intervalMonths) && !config.cadence)
    config.cadence = descCfg.intervalMonths ? "month-interval" : "interval";
  const chore = scheduleFromConfig(config, descCfg);
  return {
    title: t.title,
    rawLabels: (t.labels?.nodes || []).map((l) => l.name),
    parsedCadence: config.cadence || null,
    // Resolved miss policy: "replace" archives an unfinished overdue copy on the
    // DAILY sweep; "skip" leaves it standing until completed. Defaults from the
    // cadence (weekly-or-more-frequent is forgiven, rarer stands), so `source`
    // tells you whether a label set this or it fell out of the schedule.
    onMiss: config.onExisting || defaultOnMiss(chore),
    onMissSource: config.onExisting ? "label" : "default (cadence)",
    // A ROLLING chore is never swept whatever its policy says (the sweep bails
    // on `c.rolling` before reading it), so reporting the raw policy here was a
    // lie: `Litterbox` (every: 2d, no on-miss label -> `replace` by cadence)
    // showed as swept and was grouped under sweptWhenMissed in the inventory,
    // which is the one place this field exists to be trusted.
    sweptWhenOverdue:
      !chore.rolling && (config.onExisting || defaultOnMiss(chore)) === "replace",
    // Who owns it: a template assignee pins every occurrence; `assign:` pins
    // only the weekdays listed (the rest rotate). Both make the title
    // hand-managed, so /chores reshuffle and weight leave it alone.
    fixedAssignee: t.assignee?.name || null,
    assignDays: descCfg.assignDays || null,
    opposite: descCfg.opposite || null, // paired chore: takes the other person
    same: descCfg.same || null, // paired chore: takes the SAME person
    rotates:
      !t.assignee && !descCfg.assignDays && !descCfg.opposite && !descCfg.same,
    dom: config.dom || null,
    months: config.months || null,
    // `paused` is enforced in buildDefs (which skips the template outright), so
    // reporting a cadence-derived `next` here advertised dates that will never
    // be generated. Third place this bit: buildDefs generates, annotateTemplates
    // renders "⏸️ Paused", and this one quietly disagreed with both.
    paused: !!config.paused,
    schedule: config.paused
      ? `⏸️ Paused — ${describeSchedule(chore)}`
      : describeSchedule(chore),
    next: config.paused ? [] : nextOccurrences(chore, 5),
  };
}

// The next `count` due dates for a chore (scans up to ~400 days; pure compute).
export function nextOccurrences(chore, count, skip) {
  const out = [];
  const base = new Date();
  for (let d = 0; d < 400 && out.length < count; d++) {
    const day = new Date(base.getTime() + d * 86_400_000);
    if (!isDueToday(chore, day)) continue;
    const ymd = localDate(day).ymd;
    if (skip && skip(ymd)) continue; // e.g. a global hold window
    out.push(ymd);
  }
  return out;
}

// Add/refresh a "Schedule" comment on each template describing its cadence and
// next due dates. Comments aren't copied to spawned chores. Skips unchanged
// comments to avoid notification noise.
export async function annotateTemplates(env) {
  const projectName = recurringProject(env);
  const templates = await fetchTemplatesForAnnotation(env, projectName);

  // Active global holds make the schedule comment hold-aware: note the pause and
  // show the first dates that fall *after* it. Never let a pauses/DB hiccup kill
  // the whole annotation run.
  const todayYmd = localDate(new Date()).ymd;
  let globalHolds = [];
  try {
    globalHolds = (await getActivePauses(env)).filter(
      (p) => p.scope === "global" && p.end_date >= todayYmd,
    );
  } catch (err) {
    console.error("annotate: getActivePauses failed, ignoring holds:", err);
  }
  const isHeld = (ymd) => globalHolds.some((h) => ymd >= h.start_date && ymd <= h.end_date);
  const holdNote = globalHolds.length
    ? "\n" +
      globalHolds
        .map((h) => `⏸️ _Household paused ${h.end_date === "9999-12-31" ? "until resumed" : `until ${formatDate(h.end_date)}`}_`)
        .join("\n")
    : "";

  // Only edit comments we authored; otherwise create a fresh one (Linear blocks
  // editing another user's comment — e.g. older comments authored by a person
  // before the API key was switched to the bot).
  let viewerId = null;
  try {
    viewerId = await getViewerId(env);
  } catch (err) {
    console.error("annotate: getViewerId failed:", err);
  }

  const report = [];
  for (const t of templates) {
   try {
    const { config } = parseLabelConfig(t.labels?.nodes || []);
    const descCfg = parseDescriptionConfig(t.description);
    if ((descCfg.intervalDays || descCfg.intervalMonths) && !config.cadence)
      config.cadence = descCfg.intervalMonths ? "month-interval" : "interval";
    if (!config.cadence) { report.push({ title: t.title, action: "no-cadence", labels: (t.labels?.nodes || []).map((l) => l.name) }); continue; }

    const head = `${SCHEDULE_MARKER} _(auto-generated; not copied to spawned chores)_\n`;
    let body;
    if (config.paused) {
      body = `${head}⏸️ Paused — scheduling disabled. Remove the \`paused\` label to resume.`;
    } else {
      const chore = scheduleFromConfig(config, descCfg);
      const next = nextOccurrences(chore, 3, isHeld).map(formatDate);
      const win = [];
      if (chore.start) win.push(`from ${formatDate(chore.start)}`);
      if (chore.end) win.push(`until ${formatDate(chore.end)}`);
      const winNote = win.length ? `\n_Active ${win.join(" ")}_` : "";
      body = `${head}${describeSchedule(chore)}${winNote}${holdNote}\n**Next:** ${next.join(" · ") || "—"}`;
    }

    const sched = (t.comments?.nodes || []).filter((c) => c.body?.startsWith(SCHEDULE_MARKER));
    // Prefer our own comment; if we don't own one, create a fresh one.
    const existing = viewerId ? sched.find((c) => c.user?.id === viewerId) || null : sched[0] || null;
    if (existing?.body === body) { report.push({ title: t.title, cadence: config.cadence, action: "unchanged" }); continue; }
    const res = await upsertComment(env, t.id, existing?.id, body);
    report.push({ title: t.title, cadence: config.cadence, action: existing ? "updated" : "created", ok: res?.success ?? null });
   } catch (err) {
     console.error(`annotate: failed for "${t.title}":`, err);
     report.push({ title: t.title, action: "error", error: String(err?.message || err) });
   }
  }
  return report;
}

// ---------------------------------------------------------------------------
// ROLLING CHORES
//
// A rolling chore is not on the calendar. There is exactly ONE live instance of
// it at a time, and the next one is scheduled from when the last was COMPLETED,
// not from a weekday or a day of the month. "Clean bathrooms, every 7 days from
// the last time it was actually cleaned" rather than "every Wednesday whether or
// not last Wednesday happened".
//
// This function is the single place that invariant is enforced, and it is
// deliberately idempotent and self-correcting, because it is reached two ways:
//
//   1. the completion webhook (`handleEvent`), so the next instance appears
//      within seconds of someone checking the last one off; and
//   2. the daily cron, as a BACKSTOP over every rolling template.
//
// The backstop is the reason a dropped webhook costs a day rather than a cycle.
// A throw inside `ctx.waitUntil` surfaces nowhere, so the webhook path cannot be
// trusted on its own — it has silently eaten work in this Worker before.
// Dry-run inspector: what does runRolling actually SEE? Built because a run
// that stood down reported `live: 9` and nothing else, and three rounds of
// reasoning from the outside got the cause wrong twice. Mutates nothing.
export async function inspectRolling(env, opts = {}) {
  const defs = (await buildDefs(env)).filter((c) => c.rolling && c.teamId);
  const only = (opts.title || "").trim().toLowerCase();
  const wanted = only ? defs.filter((c) => c.title.trim().toLowerCase() === only) : defs;
  const projectName = choresProject(env);
  const byTeam = new Map();
  const out = [];
  for (const c of wanted) {
    if (!byTeam.has(c.teamId)) {
      byTeam.set(c.teamId, await fetchRollingContext(env, c.teamId, projectName));
    }
    const ctxT = byTeam.get(c.teamId);
    const mine = ctxT.issues.filter((n) => n.title === c.title);
    const open = mine.filter(
      (n) => !n.archivedAt && !["completed", "canceled"].includes(n.state?.type),
    );
    const done = mine
      .filter((n) => n.completedAt)
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
    out.push({
      title: c.title,
      every: c.intervalMonths ? `${c.intervalMonths}m` : `${c.intervalDays}d`,
      seenInContext: mine.length,
      open: open.map((n) => ({ id: n.id, due: n.dueDate, state: n.state?.type, archivedAt: n.archivedAt || null })),
      lastCompleted: done[0] ? done[0].completedAt : null,
    });
  }
  return { contextRows: [...byTeam.values()].map((v) => v.issues.length), defs: wanted.length, titles: out };
}

export async function runRolling(env, opts = {}) {
  const out = { created: 0, live: 0, raced: 0, waiting: 0, failed: 0, collapsed: 0 };

  const defs = (await buildDefs(env)).filter((c) => c.rolling && c.teamId);
  const only = (opts.title || "").trim().toLowerCase();
  const wanted = only ? defs.filter((c) => c.title.trim().toLowerCase() === only) : defs;
  if (!wanted.length) return out;

  const projectName = choresProject(env);
  const todayYmd = localDate(new Date()).ymd;
  // How far ahead a rolling instance is allowed to exist. Without a lead the
  // HVAC filter's next instance would be created the moment the last one was
  // done and then sit on the board for six months — against Linear's free-tier
  // cap of 250 active issues, and in a digest bucket nobody needs it in. Past
  // the lead the daily backstop creates it when it comes into range.
  const leadDays = Math.max(0, parseInt(env.ROLLING_LEAD_DAYS || "7", 10) || 0);
  const leadEnd = addDays(todayYmd, leadDays);
  // How many stale copies to collapse per run. Each archive is a subrequest and
  // this runs after `runWeek` on the same cron, against the Worker's limit of
  // 50 — so a one-time backlog is cleared over a few days rather than blowing
  // the budget (and taking the digest down with it) in a single morning.
  const collapseMax = Math.max(0, parseInt(env.ROLLING_COLLAPSE_MAX || "10", 10) || 0);

  const pauses = await getActivePauses(env).catch(() => []);

  const byTeam = new Map();
  for (const c of wanted) {
    if (!byTeam.has(c.teamId)) {
      byTeam.set(c.teamId, await fetchRollingContext(env, c.teamId, projectName));
    }
  }

  for (const c of wanted) {
    const ctxT = byTeam.get(c.teamId);
    const mine = ctxT.issues.filter((n) => n.title === c.title);

    // One live instance at a time. Overdue counts as live: a rolling chore that
    // is late is still the thing to do, and creating a second copy is exactly
    // the stacking the model exists to prevent.
    // `archivedAt` is load-bearing, not belt-and-braces. This context is
    // fetched with includeArchived (a rolling chore's clock starts at its last
    // COMPLETION, and completions get archived), and `archiveIssue` deliberately
    // does not change state — so an archived chore keeps statusType
    // "unstarted" forever. Filtering on state alone counted months of archived
    // history as live: it told this function to stand down when nothing was
    // actually on the board, and it made the collapse below archive the real
    // live copy while "keeping" one that was already archived.
    const open = mine
      .filter((n) => !n.archivedAt && !["completed", "canceled"].includes(n.state?.type))
      .sort((a, b) => {
        if (!a.dueDate) return b.dueDate ? 1 : 0;
        if (!b.dueDate) return -1;
        return a.dueDate.localeCompare(b.dueDate);
      });
    if (open.length) {
      out.live++;
      // COLLAPSE to one.
      //
      // Converting a template to rolling leaves behind every instance the
      // CALENDAR already materialized across the horizon — Brush Nero had
      // seven open at once the day after it was converted. The reconcile and
      // sweep passes both skip rolling titles (they have to: nothing plans a
      // rolling chore, so every one of them looks stale to reconcile and
      // permanently overdue to the sweep), which means nothing else will ever
      // clear them. Worse, they BLOCK the model: one live instance is the
      // signal to stand down, so rolling never starts.
      //
      // The earliest is kept because that is the real outstanding work; the
      // later ones are calendar artifacts for cycles that have not happened.
      // Self-healing by design, so the next conversion needs no manual pass.
      for (const extra of open.slice(1)) {
        if (out.collapsed >= collapseMax) break;
        const r = await archiveIssue(env, extra.id);
        if (r?.success === false) continue;
        out.collapsed++;
        console.log(`Rolling: collapsed a stale copy of ${c.title} due ${extra.dueDate}`);
        // Hand the claim back, so a future cycle legitimately landing on this
        // date is not blocked by the copy we just removed.
        if (extra.dueDate) {
          await releaseCreateClaim(env, `${c.teamId}::${c.title}@${extra.dueDate}`);
        }
      }
      continue;
    }

    // The clock starts at the last COMPLETION. Canceled instances are not
    // completions and must not move the clock — otherwise cancelling a chore
    // would buy a full fresh interval, which is a way to never do it.
    const done = mine
      .filter((n) => n.completedAt)
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
    const last = done[0];
    const lastYmd = last ? localDate(new Date(last.completedAt)).ymd : null;

    // Never completed: it is due now, unless `start:` holds it back. `start:`
    // is a floor on the first instance, not the anchor the interval counts from.
    const due = lastYmd
      ? nextRollingDue(lastYmd, c)
      : c.start && c.start > todayYmd
        ? c.start
        : todayYmd;
    if (!due) continue;
    if (due > leadEnd) {
      out.waiting++;
      continue;
    }
    if (pausesOn(pauses, due).some((p) => p.scope === "global")) continue;

    // Rotation follows the completer: the next one goes to the person who did
    // NOT just do it. A pinned assignee on the template overrides that.
    let members = [];
    if (env.ROTATION_MEMBERS) {
      members = matchMembers(env.ROTATION_MEMBERS, ctxT.users);
    }
    let assignee = nextRollingAssignee({
      completedBy: last?.assignee?.id || null,
      members,
      pin: c.assigneeId,
    });
    // Don't hand it to someone who is away on the day it lands.
    if (assignee && !c.assigneeId) {
      const away = pausesOn(pauses, due)
        .filter((p) => p.scope !== "global")
        .map((p) => matchMembers(p.target, ctxT.users)[0])
        .filter(Boolean);
      if (away.includes(assignee)) {
        assignee = members.find((m) => m !== assignee && !away.includes(m)) || null;
      }
    }

    const claimKey = `${c.teamId}::${c.title}@${due}`;
    if (!(await claimCreate(env, claimKey))) {
      out.raced++;
      continue;
    }
    const result = await createIssue(env, {
      teamId: c.teamId,
      title: c.title,
      description: withTemplateLink(c.description, c.templateUrl),
      dueDate: due,
      labelIds: c.labelIds,
      assigneeId: assignee,
      stateId: await getTodoStateId(env, c.teamId),
      projectId: ctxT.projectId,
    });
    if (result?.success) {
      out.created++;
      console.log(
        `Rolling: created ${c.title} (${result.issue?.identifier}) due ${due}` +
          (lastYmd ? ` — ${lastYmd} + ${c.intervalMonths ? `${c.intervalMonths}m` : `${c.intervalDays}d`}` : " — first instance"),
      );
    } else {
      out.failed++;
      await releaseCreateClaim(env, claimKey);
    }
  }

  return out;
}
