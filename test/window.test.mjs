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
