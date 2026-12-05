// Rolling chores: the next instance is scheduled from when the last one was
// COMPLETED, not from a calendar grid.
//
// WHY. "Clean bathrooms, weekly on Wednesday" is due every Wednesday whatever
// happens. Clean it on Sunday, four days late, and the next one arrives three
// days later. The completion window (./window.js) fixed how that gets *scored*;
// it did not change when the next one appears. For a chore whose day nobody
// chose, the interval should start when the work actually happened.
//
// WHICH CHORES. Three kinds, DECLARED on the template, never inferred:
//
//   required  weekday label, no directive      the day is set by something
//                                              outside the house (bin day, a
//                                              robot's run days, a real date)
//   rhythm    weekday label + `days: rhythm`   the days are a beat someone
//                                              chose to spread load; judged at
//                                              the end of the period
//   rolling   no weekday label + `every: 7d`   there is no day, only an interval
//
// `required` is the default, which is deliberately the behaviour that already
// existed: an un-migrated template cannot silently acquire a window it never
// asked for.
//
// Declared, because inference got it wrong. `windowByTitle` used to guess
// "rhythm" from "has more than one weekday", which gave `Prep for Cooper`
// (Sun/Tue/Fri — the robot's run days) a window stretching to the end of the
// week. Prepping on Saturday for a Tuesday run is worthless. Nothing in the
// data distinguishes "three days because I spread them" from "three days
// because a machine runs on them"; only the person who set it up knows.
//
// Everything here is pure. The Linear and D1 work lives in recurring.js and
// index.js so these rules can be tested directly.

import { addDays, daysBetweenYmd, dowOfYmd } from "./window.js";

export const DAY_MODES = new Set(["required", "rhythm"]);

// Same day-of-month, N months on, clamped to the target month's length so
// Jan 31 + 1 month is Feb 28 rather than rolling into March.
export function addMonths(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1, 12));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0, 12)).getUTCDate();
  const day = Math.min(d, last);
  const mm = String(target.getUTCMonth() + 1).padStart(2, "0");
  return `${target.getUTCFullYear()}-${mm}-${String(day).padStart(2, "0")}`;
}

export const isRolling = (c) =>
  !!c && !c.days?.length && !!(c.intervalDays || c.intervalMonths);

// When the next instance is due, given when this one was finished.
//
// `start:` keeps its existing meaning — first eligible date — so a rolling
// chore that would land before its start is held until then. It is NOT the
// interval anchor any more; completion is.
export function nextRollingDue(completedYmd, { intervalDays, intervalMonths, start } = {}) {
  if (!completedYmd) return null;
  const next = intervalMonths
    ? addMonths(completedYmd, intervalMonths)
    : intervalDays
      ? addDays(completedYmd, intervalDays)
      : null;
  if (!next) return null;
  return start && next < start ? start : next;
}

// Who gets the next one. Rotation follows the COMPLETER, not the previous
// assignee: if Alex lets it slip and Kristal takes it over, the next one goes
// to Alex. That is what sweep debt did for calendar chores, and rolling chores
// are never swept, so it has to happen here instead.
//
// Returns null when it cannot be decided, which means "fall through to the
// normal rotation" rather than "nobody".
export function nextRollingAssignee({ completedBy, members = [], pin } = {}) {
  if (pin) return pin; // template assignee / assign: / opposite: / same: still win
  if (!completedBy || members.length < 2) return null;
  const others = members.filter((m) => m !== completedBy);
  // completedBy not in the rotation at all (a guest, a renamed user): no basis
  // for alternating, so let the normal rotation decide.
  if (others.length === members.length) return null;
  return others[0] ?? null;
}

// How urgent, relative to the chore's OWN interval rather than a fixed number
// of days. A 2-day chore and a 6-month chore cannot share a lateness scale.
//
//   upcoming      before the due date
//   due           due date through due + window
//   overdue       after the window, up to due + interval
//   cost-a-cycle  due + interval or later: a whole cycle has now been lost
//
// `windowDays` is clamped to `interval - 2`, which leaves at least one overdue
// day. Clamping to `interval - 1` is NOT enough: with a 3-day interval that
// window runs through due+2 and `cost-a-cycle` starts at due+3, so the overdue
// band is empty and the chore jumps from "fine" straight to "cost a cycle".
// (A 1-day interval has no room for an overdue day either way.)
// Real configs are nowhere near the clamp — Clean bathrooms is a 4-day window
// on 7 days — so this only catches a template that asks for something
// incoherent.
export function rollingStage({ dueDate, today, windowDays = 0, intervalDays, intervalMonths } = {}) {
  if (!dueDate || !today) return null;
  const span = intervalMonths
    ? daysBetweenYmd(addMonths(dueDate, intervalMonths), dueDate)
    : intervalDays || 0;
  if (today < dueDate) return "upcoming";
  const w = span > 0 ? Math.min(windowDays, Math.max(0, span - 2)) : windowDays;
  const late = daysBetweenYmd(today, dueDate);
  if (late <= w) return "due";
  if (span > 0 && late >= span) return "cost-a-cycle";
  return "overdue";
}

// Cycles done against cycles the interval asked for, over a date range.
//
// This replaces on-time/late/missed for rolling chores, which do not have a
// meaningful "late": the chore floats by design, and the only real question is
// whether it happened often enough. "Clean bathrooms: 5 of 6" says that; "3
// late, 1 missed" does not.
export function cyclesDoneVsExpected(completedDates, { intervalDays, intervalMonths, since, until } = {}) {
  const done = (completedDates || []).filter(
    (d) => d && (!since || d >= since) && (!until || d <= until),
  ).length;
  if (!since || !until) return { done, expected: null };
  const spanDays = daysBetweenYmd(until, since) + 1;
  const cycle = intervalMonths ? intervalMonths * 30.44 : intervalDays || 0;
  if (cycle <= 0) return { done, expected: null };
  return { done, expected: Math.max(1, Math.round(spanDays / cycle)) };
}

// Re-exported so callers do not reach past this module for a weekday.
export const dayOfWeek = dowOfYmd;
