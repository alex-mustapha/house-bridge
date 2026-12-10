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

// How a chore's timing READS to a person, as one short phrase.
//
// Kristal's feedback, 2026-12-10: "Liked it better when it said X days left or
// X days late instead of the date it is/was due." Lateness used to be rendered
// and was deliberately removed (see discord.js) because "3 days late" implied a
// deadline almost nothing in this house actually has. That objection holds for
// "late" and NOT for "left": days-left is windowLeft() -- the real count of
// days before the chore is scored as missed, already the number that governs
// sweeping -- and it is the one figure that answers "do this now or let it go".
//
// So both come back, each meaning something true:
//   today  -- due today and the window is still open
//   left   -- past due but inside the window: n days to do it, today included
//   late   -- the window has CLOSED. n counts from the DUE DATE, not from the
//             close, because the due date is the date written on the chore and
//             the number a person works out in their head. The window decides
//             WHETHER it is late; the due date decides by how much.
//   soon   -- not due yet. Only upcoming lists see this; the widget's own list
//             is filtered to today-or-earlier.
export function relativeDue({ dueDate, today, windowDays = 0 }) {
  if (!dueDate || !today) return null;
  if (dueDate > today) return { kind: "soon", n: daysBetweenYmd(dueDate, today) };
  const close = windowCloses(dueDate, windowDays);
  if (today > close) return { kind: "late", n: Math.max(1, daysBetweenYmd(today, dueDate)) };
  if (dueDate === today) return { kind: "today", n: 0 };
  return { kind: "left", n: windowLeft(dueDate, today, windowDays) };
}

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// The phrase itself, in ONE place, so the widget and the digest cannot drift
// into saying different things about the same chore on the same morning.
export function relLabel(rel) {
  if (!rel) return "";
  if (rel.kind === "today") return "today";
  if (rel.kind === "soon") return rel.n === 1 ? "tomorrow" : `in ${plural(rel.n, "day")}`;
  if (rel.kind === "left") return `${plural(rel.n, "day")} left`;
  if (rel.kind === "late") return `${plural(rel.n, "day")} late`;
  return "";
}

// Sort key for a list of outstanding chores: ascending = do this one first.
//
// While the lists rendered DATES, oldest-due-first was self-evidently ordered
// and the window was deliberately kept out of it — a generous window is not a
// judgement about how long something has been sitting. Rendering the phrase
// instead broke that: "22 days late / 26 days left / 10 days left / 2 days
// late" down a column reads as unsorted, because the number on the line and
// the thing being sorted by were no longer the same quantity.
//
// So the key IS the quantity on the line. One axis — how long until this is
// (or was) scored a miss:
//
//   already missed  — first, most-late at the top, by the days-late shown
//   open window     — least slack first, which correctly ranks a chore due
//                      today with no window ABOVE one due today with five
//                      days of window: windowLeft counts today, so the former
//                      is 1 and the latter 6
//   not due yet     — after everything live, soonest first
//   no date at all  — last. Nothing to rank it by, and sorting it as the
//                      beginning of time parks it permanently at the top.
//
// BIG is only a band separator; nothing in this house is a million days late.
const BIG = 1e6;
export function urgencyKey({ dueDate, today, windowDays = 0 }) {
  if (!dueDate || !today) return Infinity;
  const rel = relativeDue({ dueDate, today, windowDays });
  if (!rel) return Infinity;
  if (rel.kind === "late") return -(BIG + rel.n);
  if (rel.kind === "soon") return BIG + rel.n;
  return windowLeft(dueDate, today, windowDays);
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
