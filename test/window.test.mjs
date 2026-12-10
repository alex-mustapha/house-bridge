// src/window.js — the one definition of a completion window and of "late".
//
// This file exists because four surfaces used to answer "was this late?"
// independently and only the digest knew windows existed. The guard that
// matters most here is simply CALLING every export: `node --check` accepts a
// cross-scope ReferenceError (a helper defined in one function and used in
// another), and that exact bug shipped green in this repo once already.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays,
  daysBetweenYmd,
  dowOfYmd,
  daysToWeekEnd,
  windowDaysFor,
  windowCloses,
  daysLate,
  windowLeft,
  relativeDue,
  relLabel,
  urgencyKey,
  choreOutcome,
  STATUS_OF_KIND,
} from "../src/window.js";

const NL = String.fromCharCode(10);

test("every export is callable", () => {
  // Deliberately dumb. If any of these throws a ReferenceError the module is
  // broken in a way `node --check` cannot see.
  const calls = [
    () => addDays("2026-10-17", 1),
    () => daysBetweenYmd("2026-10-18", "2026-10-17"),
    () => dowOfYmd("2026-10-17"),
    () => daysToWeekEnd("2026-10-17"),
    () => windowDaysFor("x", new Map(), "2026-10-17"),
    () => windowCloses("2026-10-17", 2),
    () => daysLate("2026-10-20", "2026-10-17", 2),
    () => windowLeft("2026-10-17", "2026-10-17", 2),
    () => choreOutcome({ dueDate: "2026-10-17", today: "2026-10-17" }),
  ];
  for (const c of calls) assert.doesNotThrow(c);
  assert.equal(typeof STATUS_OF_KIND.onTime, "string");
});

test("addDays moves forward, not back", () => {
  // shiftYmd (from streak.js) counts BACKWARDS, so this wrapper negates it. Get
  // the sign wrong and every window closes before it opens.
  assert.equal(addDays("2026-10-17", 1), "2026-10-18");
  assert.equal(addDays("2026-10-17", 0), "2026-10-17");
  assert.equal(addDays("2026-10-31", 1), "2026-11-01", "crosses a month");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01", "crosses a year");
});

test("addDays crosses the DST boundary without drifting", () => {
  // US DST ends 2026-11-01. Parsed at UTC noon so the date cannot shift.
  assert.equal(addDays("2026-10-31", 2), "2026-11-02");
  assert.equal(addDays("2026-03-07", 2), "2026-03-09");
});

test("daysToWeekEnd treats Sunday as the end of the week", () => {
  // Matches the existing "anyday" convention in recurring.js: a weekly chore
  // with no weekday label is due Sunday, commented "once — due end of week".
  const cases = [
    ["2026-10-18", 0, "Sunday"],
    ["2026-10-19", 6, "Monday"],
    ["2026-10-21", 4, "Wednesday"],
    ["2026-10-23", 2, "Friday"],
    ["2026-10-24", 1, "Saturday"],
  ];
  for (const [ymd, want, label] of cases) {
    assert.equal(daysToWeekEnd(ymd), want, `${label} (${ymd})`);
  }
});

test("windowDaysFor: absent title means no window", () => {
  assert.equal(windowDaysFor("Nothing", new Map(), "2026-10-17"), 0);
  assert.equal(windowDaysFor("Nothing", undefined, "2026-10-17"), 0, "no map at all");
  assert.equal(windowDaysFor(undefined, new Map([["x", 3]]), "2026-10-17"), 0, "no title");
});

test("windowDaysFor accepts a plain number as shorthand", () => {
  const m = new Map([["thing", 4]]);
  assert.equal(windowDaysFor("Thing", m, "2026-10-17"), 4);
  assert.equal(windowDaysFor("  THING  ", m, "2026-10-17"), 4, "trimmed and case-folded");
});

test("windowDaysFor rejects a negative or zero spec", () => {
  assert.equal(windowDaysFor("a", new Map([["a", -5]]), "2026-10-17"), 0);
  assert.equal(windowDaysFor("b", new Map([["b", { days: -2 }]]), "2026-10-17"), 0);
});

test("toPeriodEnd stretches the window to the end of that week", () => {
  // Cook Dinner is Mon/Wed/Fri: a 2-day gap between occurrences, so a fixed
  // window can never exceed 1 and every day-shift reads as lateness. Judging
  // at the end of the week means a Thursday dinner satisfies Wednesday's slot.
  const m = new Map([["cook dinner", { days: 1, toPeriodEnd: true }]]);
  assert.equal(windowDaysFor("Cook Dinner", m, "2026-10-19"), 6, "Monday -> Sunday");
  assert.equal(windowDaysFor("Cook Dinner", m, "2026-10-21"), 4, "Wednesday -> Sunday");
  assert.equal(windowDaysFor("Cook Dinner", m, "2026-10-23"), 2, "Friday -> Sunday");
});

test("toPeriodEnd never SHORTENS an explicit window", () => {
  // A Sunday occurrence has 0 days left in its week, but a template asking for
  // 5 days must still get 5 — otherwise adding days-per-week to a chore would
  // silently revoke the window it already had.
  const m = new Map([["x", { days: 5, toPeriodEnd: true }]]);
  assert.equal(windowDaysFor("x", m, "2026-10-18"), 5, "Sunday: keeps its own 5");
  assert.equal(windowDaysFor("x", m, "2026-10-19"), 6, "Monday: the week is longer");
});

test("toPeriodEnd with no due date falls back to the fixed window", () => {
  const m = new Map([["x", { days: 2, toPeriodEnd: true }]]);
  assert.equal(windowDaysFor("x", m, null), 2);
});

test("window: N means the due day PLUS N, so N+1 usable days", () => {
  // Pinned hard: `Put away laundry` is Saturday with `window: 6` precisely so
  // that Friday is the deadline. Off by one here moves that to Thursday.
  assert.equal(windowCloses("2026-10-17", 6), "2026-10-23", "Sat + 6 = Fri");
  assert.equal(windowCloses("2026-10-17", 0), "2026-10-17", "no window: the due date");
});

test("daysLate counts from the window close, floored at one", () => {
  // 3 days past a 2-day window is ONE day late, not three.
  assert.equal(daysLate("2026-10-20", "2026-10-17", 2), 1);
  assert.equal(daysLate("2026-10-19", "2026-10-17", 2), 0, "inside the window");
  assert.equal(daysLate("2026-10-17", "2026-10-17", 2), 0, "on the due date");
  assert.equal(daysLate("2026-10-24", "2026-10-17", 2), 5);
  assert.equal(daysLate("2026-10-20", "2026-10-17", 0), 3, "no window: from the due date");
});

test("daysLate is zero when there is nothing to compare", () => {
  assert.equal(daysLate(null, "2026-10-17", 2), 0);
  assert.equal(daysLate("2026-10-20", null, 2), 0);
});

test("windowLeft counts the days remaining including today", () => {
  const due = "2026-10-17";
  assert.equal(windowLeft(due, "2026-10-17", 3), 4, "opens on the due date: 4 usable days");
  assert.equal(windowLeft(due, "2026-10-18", 3), 3);
  assert.equal(windowLeft(due, "2026-10-20", 3), 1, "the last day");
  assert.equal(windowLeft(due, "2026-10-21", 3), 0, "closed");
});

test("windowLeft is zero before the window opens", () => {
  // A future chore belongs in Upcoming, not in a countdown.
  assert.equal(windowLeft("2026-10-20", "2026-10-17", 3), 0);
});

test("windowLeft on an unwindowed chore is 1 on its due date, 0 after", () => {
  assert.equal(windowLeft("2026-10-17", "2026-10-17", 0), 1);
  assert.equal(windowLeft("2026-10-17", "2026-10-18", 0), 0);
});

test("choreOutcome: cancelled is its own kind, checked before completion", () => {
  // A cancelled chore has no completedAt, so before this branch existed it fell
  // through to `missed` — which both deflated the score and listed deliberate
  // cancellations under "what slipped".
  const o = choreOutcome({
    stateType: "canceled",
    dueDate: "2026-10-17",
    today: "2026-10-30",
    completedYmd: "2026-10-18",
  });
  assert.deepEqual(o, { kind: "canceled" }, "cancelled wins over a completion date");
});

test("choreOutcome classifies the four live states", () => {
  const base = { dueDate: "2026-10-17", today: "2026-10-25", windowDays: 2 };
  assert.deepEqual(choreOutcome({ ...base, completedYmd: "2026-10-19" }), { kind: "onTime" },
    "finished on the last day of its window");
  assert.deepEqual(choreOutcome({ ...base, completedYmd: "2026-10-21" }),
    { kind: "late", daysLate: 2 });
  assert.equal(choreOutcome({ ...base }).kind, "missed", "nothing recorded, window closed");
  assert.equal(choreOutcome({ ...base, today: "2026-10-18" }).kind, "open",
    "nothing recorded, window still open");
});

test("choreOutcome: the window is what separates open from missed", () => {
  // The whole point. Same chore, same day, different window.
  const at = (windowDays) =>
    choreOutcome({ dueDate: "2026-10-17", today: "2026-10-19", windowDays }).kind;
  assert.equal(at(0), "missed", "no window: overdue the day after");
  assert.equal(at(2), "open", "a 2-day window still has today in it");
});

test("STATUS_OF_KIND covers every kind choreOutcome can return", () => {
  // db.js maps outcomes straight through this table into chore_log.status. A
  // missing key would store `undefined` and silently drop the row from every
  // count that filters on status.
  const kinds = ["canceled", "onTime", "late", "missed", "open"];
  for (const k of kinds) {
    assert.equal(typeof STATUS_OF_KIND[k], "string", `${k} has a status string`);
  }
  assert.equal(Object.keys(STATUS_OF_KIND).length, kinds.length, "and nothing else");
  assert.ok(!NL.includes("x"), "sanity");
});

// --- the phrase a person reads ----------------------------------------------
// Kristal, 2026-12-10: "Liked it better when it said X days left or X days
// late instead of the date it is/was due." Both surfaces print relLabel, so
// what this file pins is what the household actually sees.

test("inside the window it counts down, past it counts up", () => {
  // Due Dec 1 with a 3-day window: the window closes Dec 4.
  const left = relativeDue({ dueDate: "2026-12-01", today: "2026-12-03", windowDays: 3 });
  assert.deepEqual(left, { kind: "left", n: 2 }, "Dec 3 and Dec 4 remain");
  const late = relativeDue({ dueDate: "2026-12-01", today: "2026-12-06", windowDays: 3 });
  assert.deepEqual(late, { kind: "late", n: 5 }, "late counts from the DUE DATE, not the close");
});

test("the due date decides HOW late, the window decides WHETHER", () => {
  // The same chore on the same day is either fine or late depending only on
  // its window -- but once it is late, the count is the same plain subtraction
  // from the due date either way. A count from the close would read "1 day
  // late" on a chore whose date says Dec 1 while today is Dec 6, which is the
  // kind of arithmetic nobody can follow.
  const d = { dueDate: "2026-12-01", today: "2026-12-06" };
  assert.deepEqual(relativeDue({ ...d, windowDays: 0 }), { kind: "late", n: 5 });
  assert.deepEqual(relativeDue({ ...d, windowDays: 3 }), { kind: "late", n: 5 });
  assert.equal(relativeDue({ ...d, windowDays: 10 }).kind, "left", "still inside a long window");
});

test("the day it lands says today, however long the window is", () => {
  assert.deepEqual(relativeDue({ dueDate: "2026-12-08", today: "2026-12-08", windowDays: 5 }), {
    kind: "today", n: 0,
  });
  assert.deepEqual(relativeDue({ dueDate: "2026-12-08", today: "2026-12-08", windowDays: 0 }), {
    kind: "today", n: 0,
  });
});

test("the last day of a window is one day left, not zero", () => {
  // windowLeft counts inclusively, so the final day must never render as
  // "0 days left" -- there is still today.
  assert.deepEqual(relativeDue({ dueDate: "2026-12-01", today: "2026-12-04", windowDays: 3 }), {
    kind: "left", n: 1,
  });
});

test("a day past a zero window is one day late, never zero", () => {
  assert.deepEqual(relativeDue({ dueDate: "2026-12-07", today: "2026-12-08", windowDays: 0 }), {
    kind: "late", n: 1,
  });
});

test("a chore not due yet is soon, not left", () => {
  // "3 days left" on something that has not landed would read as slack it does
  // not have; the window has not even opened.
  assert.deepEqual(relativeDue({ dueDate: "2026-12-11", today: "2026-12-08" }), { kind: "soon", n: 3 });
  assert.deepEqual(relativeDue({ dueDate: "2026-12-09", today: "2026-12-08" }), { kind: "soon", n: 1 });
});

test("no date means no phrase at all", () => {
  assert.equal(relativeDue({ dueDate: null, today: "2026-12-08" }), null);
  assert.equal(relativeDue({ dueDate: "2026-12-08", today: null }), null);
  assert.equal(relLabel(null), "", "and an absent phrase renders as nothing, not 'undefined'");
});

test("one day is singular, everything else plural", () => {
  assert.equal(relLabel({ kind: "late", n: 1 }), "1 day late");
  assert.equal(relLabel({ kind: "late", n: 2 }), "2 days late");
  assert.equal(relLabel({ kind: "left", n: 1 }), "1 day left");
  assert.equal(relLabel({ kind: "left", n: 4 }), "4 days left");
  assert.equal(relLabel({ kind: "soon", n: 1 }), "tomorrow", "'in 1 day' is not how anyone speaks");
  assert.equal(relLabel({ kind: "soon", n: 2 }), "in 2 days");
  assert.equal(relLabel({ kind: "today", n: 0 }), "today");
});

test("the count survives both DST changes", () => {
  // Nov 1 2026 falls back (a 25-hour day) and Mar 8 2026 springs forward (23).
  // Counting in elapsed hours would round either one to the wrong day.
  assert.equal(relativeDue({ dueDate: "2026-10-31", today: "2026-11-02" }).n, 2);
  assert.equal(relativeDue({ dueDate: "2026-03-07", today: "2026-03-09" }).n, 2);
});

test("an unknown kind renders as nothing rather than throwing", () => {
  assert.equal(relLabel({ kind: "wat", n: 3 }), "");
});

// --- the order the phrase has to be read in ---------------------------------
// Ordering by due date was self-evident while the line showed a date. Showing
// a countdown instead means the column must be sorted BY that countdown.

const TD = "2026-12-10";
const key = (dueDate, windowDays = 0) => urgencyKey({ dueDate, today: TD, windowDays });
const order = (rows) =>
  [...rows].sort((a, b) => key(a[1], a[2]) - key(b[1], b[2])).map((r) => r[0]);

test("missed, then live, then upcoming, then undated", () => {
  assert.deepEqual(
    order([
      ["undated", null, 0],
      ["upcoming", "2026-12-12", 0],
      ["live", TD, 0],
      ["missed", "2026-12-08", 0],
    ]),
    ["missed", "live", "upcoming", "undated"],
  );
});

test("among missed chores the most overdue leads", () => {
  assert.deepEqual(
    order([["recent", "2026-12-09", 0], ["ancient", "2026-11-10", 0], ["older", "2026-12-01", 0]]),
    ["ancient", "older", "recent"],
  );
});

test("among live chores the least slack leads, not the oldest", () => {
  // The whole reversal in one assertion: "slack" is due two days before
  // "tight" and is therefore OLDER, but it has a fortnight of window left and
  // tight has only today.
  assert.deepEqual(
    order([["slack", "2026-12-08", 14], ["tight", TD, 0]]),
    ["tight", "slack"],
  );
});

test("a chore due today with a long window is not urgent", () => {
  // windowLeft counts today, so no window is 1 and a five-day window is 6.
  assert.ok(key(TD, 0) < key(TD, 5));
});

test("one day late outranks every chore still inside its window", () => {
  assert.ok(key("2026-12-09", 0) < key(TD, 0), "late beats the tightest live chore");
});

test("the soonest upcoming chore leads its band", () => {
  assert.ok(key("2026-12-11", 0) < key("2026-12-20", 0));
  assert.ok(key(TD, 30) < key("2026-12-11", 0), "but a live chore still comes first");
});

test("no date sorts last however the key is compared", () => {
  assert.equal(key(null, 0), Infinity);
  assert.equal(urgencyKey({ dueDate: TD, today: null }), Infinity);
});
