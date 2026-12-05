// THE one definition of a chore's completion window, and of what "late" means.
//
// A window is the span in which a chore may be done. The due date OPENS it;
// `due + windowDays` CLOSES it. **The close is the deadline** — a chore
// finished inside its window is on time, full stop.
//
// Why this file exists: four surfaces used to decide on_time/late/missed
// independently, and only one of them (the digest) knew about windows. On
// 2026-12-05, 82 of 146 outcomes stored as `late` had been completed inside
// their own window — the recap and the monthly review were reporting slack as
// failure, which made Laundry (11 of its 12 "late" in-window) look like the
// worst chore in the house when it was one of the best.
//
// The directive was called `grace:`, which is why this went unnoticed for so
// long: the name said "forgiveness for being late" and the code believed it.
// `window:` is the name now; `grace:` still parses, and means the same thing.
//
// Everything that classifies an outcome goes through here: db.js (what gets
// stored in chore_log), stats.js (the weekly recap), insights.js (the monthly
// review) and discord.js (the daily digest).

import { shiftYmd } from "./streak.js";

// `shiftYmd(ymd, n)` goes n days BACK, so adding days is a negative shift.
export const addDays = (ymd, n) => shiftYmd(ymd, -n);

export const daysBetweenYmd = (a, b) => {
  const p = (s) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((p(a) - p(b)) / 86_400_000);
};

// Day-of-week for a ymd, 0=Sun. Parsed at UTC noon so DST cannot shift it.
export const dowOfYmd = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
};

// Days from `ymd` to the end of its week, where weeks end Sunday. This matches
// the existing "anyday" convention in recurring.js (a weekly chore with no
// weekday label is due Sunday — "once, due end of week").
export const daysToWeekEnd = (ymd) => {
  const dow = dowOfYmd(ymd);
  return dow === 0 ? 0 : 7 - dow;
};

// A window spec is either a plain number of days, or
// `{ days, toPeriodEnd }` where `toPeriodEnd` stretches the window to the end
// of the chore's period. `toPeriodEnd` is what multiple-times-per-week chores
// use: Cook Dinner is Mon/Wed/Fri, so its gap between occurrences is 2 days
// and a fixed window can never exceed 1. Judging it at the period end instead
// means a Thursday dinner satisfies the Wednesday slot — the week still got
// its three dinners, which is the actual requirement. A week that ends short
// still records a miss.
export function windowDaysFor(title, windowByTitle, dueDate) {
  const spec = windowByTitle?.get?.((title || "").trim().toLowerCase());
  if (spec == null) return 0;
  if (typeof spec === "number") return spec > 0 ? spec : 0;
  let n = spec.days > 0 ? spec.days : 0;
  if (spec.toPeriodEnd && dueDate) n = Math.max(n, daysToWeekEnd(dueDate));
  return n;
}

export const windowCloses = (dueDate, windowDays = 0) =>
  windowDays > 0 ? addDays(dueDate, windowDays) : dueDate;

// Days past the window close, floored at 1. 0 means "not late".
export function daysLate(completedYmd, dueDate, windowDays = 0) {
  if (!completedYmd || !dueDate) return 0;
  const close = windowCloses(dueDate, windowDays);
  if (completedYmd <= close) return 0;
  return Math.max(1, daysBetweenYmd(completedYmd, close));
}

// Days of window remaining on `today`, INCLUDING today. 0 once the window has
// closed, so a caller can treat 0 as "this is now overdue".
export function windowLeft(dueDate, today, windowDays = 0) {
  if (!dueDate || !today) return 0;
  const close = windowCloses(dueDate, windowDays);
  if (today > close) return 0;
  if (today < dueDate) return 0; // window has not opened yet
  return daysBetweenYmd(close, today) + 1;
}

// The single outcome classifier.
//
// `canceled` stays its own kind on purpose: a chore you decided not to do is
// neither work completed nor work missed, and folding it into either
// misreports the week.
export function choreOutcome({ completedYmd, dueDate, today, stateType, windowDays = 0 }) {
  if (stateType === "canceled") return { kind: "canceled" };
  if (completedYmd) {
    const n = daysLate(completedYmd, dueDate, windowDays);
    return n ? { kind: "late", daysLate: n } : { kind: "onTime" };
  }
  const close = windowCloses(dueDate, windowDays);
  if (today && close < today) return { kind: "missed" };
  return { kind: "open" };
}

// chore_log.status strings, so db.js and insights.js agree on the spelling.
export const STATUS_OF_KIND = {
  canceled: "canceled",
  onTime: "on_time",
  late: "late",
  missed: "missed",
  open: "open",
};
