// Rolling chores and the three cadence kinds (src/rolling.js).
//
// The rule being protected here is that the kind is DECLARED, never inferred.
// The previous version guessed "the days are a rhythm" from "has more than one
// weekday", which gave `Prep for Cooper` — Sun/Tue/Fri, the robot's run days —
// a window stretching to the end of the week. Several tests below exist only to
// pin that a Prep-for-Cooper-shaped template gets nothing by default.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addMonths,
  isRolling,
  nextRollingDue,
  nextRollingAssignee,
  rollingStage,
  cyclesDoneVsExpected,
  DAY_MODES,
} from "../src/rolling.js";
import {
  parseDescriptionConfig,
  parseLabelConfig,
  scheduleFromConfig,
  describeSchedule,
  judgedAtPeriodEnd,
} from "../src/recurring.js";

const shape = (labels, desc) =>
  scheduleFromConfig(parseLabelConfig(labels.map((n, i) => ({ id: `L${i}`, name: n }))).config,
    parseDescriptionConfig(desc || ""));

test("every export is callable", () => {
  // node --check accepts a cross-scope ReferenceError; only calling finds it.
  const calls = [
    () => addMonths("2026-01-31", 1),
    () => isRolling({ intervalDays: 7 }),
    () => nextRollingDue("2026-12-05", { intervalDays: 7 }),
    () => nextRollingAssignee({ completedBy: "Alex", members: ["Alex", "Kristal"] }),
    () => rollingStage({ dueDate: "2026-12-05", today: "2026-12-05", intervalDays: 7 }),
    () => cyclesDoneVsExpected([], { intervalDays: 7, since: "2026-11-01", until: "2026-12-01" }),
  ];
  for (const c of calls) assert.doesNotThrow(c);
  assert.ok(DAY_MODES.has("rhythm") && DAY_MODES.has("required"));
});

// --- addMonths ---------------------------------------------------------------

test("addMonths clamps to the shorter month instead of overflowing", () => {
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28", "Jan 31 + 1m is not Mar 3");
  assert.equal(addMonths("2026-03-31", 1), "2026-04-30");
  assert.equal(addMonths("2028-01-31", 1), "2028-02-29", "leap year");
});

test("addMonths crosses the year and handles multi-month steps", () => {
  assert.equal(addMonths("2026-11-15", 1), "2026-12-15");
  assert.equal(addMonths("2026-12-15", 1), "2027-01-15");
  assert.equal(addMonths("2026-10-05", 6), "2027-04-05");
});

// --- which kind --------------------------------------------------------------

test("isRolling needs an interval AND no weekdays", () => {
  assert.equal(isRolling({ intervalDays: 7 }), true);
  assert.equal(isRolling({ intervalMonths: 3 }), true);
  assert.equal(isRolling({ intervalDays: 7, days: ["monday"] }), false, "a weekday wins");
  assert.equal(isRolling({ cadence: "weekly", days: ["monday"] }), false);
  assert.equal(isRolling({}), false);
  assert.equal(isRolling(null), false);
});

test("the default day mode is required, so nothing changes by accident", () => {
  // The whole point of the default. An un-migrated template must not acquire a
  // period-end window just because it has several weekdays.
  const cooper = shape(["weekly", "sunday", "tuesday", "friday"]);
  assert.equal(cooper.dayMode, "required");
  assert.equal(judgedAtPeriodEnd(cooper), false, "Prep for Cooper shape gets NO window");
});

test("days: rhythm opts a chore into period-end judgement", () => {
  const dinner = shape(["weekly", "monday", "wednesday", "friday"], "days: rhythm");
  assert.equal(dinner.dayMode, "rhythm");
  assert.equal(judgedAtPeriodEnd(dinner), true);
});

test("days: required can be stated explicitly and is the same as omitting it", () => {
  assert.equal(shape(["weekly", "monday"], "days: required").dayMode, "required");
  assert.equal(shape(["weekly", "monday"]).dayMode, "required");
});

test("a bad days: value falls back to required rather than throwing", () => {
  assert.equal(parseDescriptionConfig("days: whenever").dayMode, undefined);
  assert.equal(shape(["weekly", "monday"], "days: whenever").dayMode, "required");
});

test("rhythm only applies to weekly-family cadences", () => {
  // `days: rhythm` on a monthly chore has nothing to mean — monthly schedules
  // by day-of-month, so there are no weekday labels for it to reinterpret.
  const monthly = shape(["monthly", "first"], "days: rhythm");
  assert.equal(judgedAtPeriodEnd(monthly), false);
});

test("the schedule shape reports rolling, and a weekday cancels it", () => {
  assert.equal(shape([], "every: 7d").rolling, true);
  assert.equal(shape(["weekly", "wednesday"], "every: 7d").rolling, false,
    "a weekday label means calendar, whatever every: says");
  assert.equal(shape(["weekly", "wednesday"]).rolling, false);
});

// --- next due ----------------------------------------------------------------

test("the next due date counts from the completion, not the due date", () => {
  // The entire feature in one assertion. Due Wednesday, cleaned Sunday, and the
  // next one is the Sunday after — not three days later.
  assert.equal(nextRollingDue("2026-12-06", { intervalDays: 7 }), "2026-12-13");
});

test("next due handles month intervals", () => {
  assert.equal(nextRollingDue("2026-12-05", { intervalMonths: 3 }), "2027-03-05");
});

test("start: is a floor on the next due date, not the anchor", () => {
  // `start:` keeps its existing meaning — first eligible date. Refill Olive's
  // Solencia uses it that way.
  assert.equal(nextRollingDue("2026-07-01", { intervalDays: 7, start: "2026-08-01" }), "2026-08-01");
  assert.equal(nextRollingDue("2026-09-01", { intervalDays: 7, start: "2026-08-01" }), "2026-09-08",
    "once past the start it has no further effect");
});

test("next due is null when there is nothing to compute from", () => {
  assert.equal(nextRollingDue(null, { intervalDays: 7 }), null);
  assert.equal(nextRollingDue("2026-12-05", {}), null, "no interval");
});

// --- next assignee -----------------------------------------------------------

const BOTH = ["Alex", "Kristal"];

test("rotation follows the completer, not the previous assignee", () => {
  // Alex lets it slip, Kristal takes it over: the next one is Alex's. This is
  // what sweep debt does for calendar chores, and rolling chores are never
  // swept.
  assert.equal(nextRollingAssignee({ completedBy: "Kristal", members: BOTH }), "Alex");
  assert.equal(nextRollingAssignee({ completedBy: "Alex", members: BOTH }), "Kristal");
});

test("a pin beats the rotation", () => {
  assert.equal(nextRollingAssignee({ completedBy: "Alex", members: BOTH, pin: "Alex" }), "Alex",
    "a fixed owner keeps it even after completing it");
});

test("undecidable cases return null, meaning fall through to normal rotation", () => {
  assert.equal(nextRollingAssignee({ members: BOTH }), null, "nobody recorded as completer");
  assert.equal(nextRollingAssignee({ completedBy: "Alex", members: ["Alex"] }), null, "no one to alternate with");
  assert.equal(nextRollingAssignee({ completedBy: "Alex" }), null, "no members resolved");
  assert.equal(nextRollingAssignee({ completedBy: "Guest", members: BOTH }), null,
    "completer is outside the rotation, so there is no basis for alternating");
});

// --- urgency stages ----------------------------------------------------------

test("the four stages, relative to the chore's own interval", () => {
  const at = (today) => rollingStage({ dueDate: "2026-12-05", today, windowDays: 2, intervalDays: 7 });
  assert.equal(at("2026-12-04"), "upcoming");
  assert.equal(at("2026-12-05"), "due", "the due date itself");
  assert.equal(at("2026-12-07"), "due", "last day of the window");
  assert.equal(at("2026-12-08"), "overdue");
  assert.equal(at("2026-12-11"), "overdue", "still inside one interval");
  assert.equal(at("2026-12-12"), "cost-a-cycle", "due + 7: a whole cycle lost");
  assert.equal(at("2026-12-30"), "cost-a-cycle");
});

test("a window is clamped below the interval so overdue cannot vanish", () => {
  // Without the clamp a window >= the interval would take the chore straight
  // from "due" to "cost-a-cycle" with no overdue stage at all. Clamping to
  // interval - 1 is not enough either: it still leaves the overdue band empty.
  const at = (today) => rollingStage({ dueDate: "2026-12-05", today, windowDays: 30, intervalDays: 3 });
  assert.equal(at("2026-12-06"), "due", "clamped to interval - 2 = 1 day of window");
  assert.equal(at("2026-12-07"), "overdue", "the overdue day the clamp exists to preserve");
  assert.equal(at("2026-12-08"), "cost-a-cycle");
});

test("a chore with no window is overdue the day after it is due", () => {
  // Brush Nero: every 3 days, no window.
  const at = (today) => rollingStage({ dueDate: "2026-12-05", today, intervalDays: 3 });
  assert.equal(at("2026-12-05"), "due");
  assert.equal(at("2026-12-06"), "overdue");
  assert.equal(at("2026-12-08"), "cost-a-cycle");
});

test("stages work on a month interval", () => {
  const at = (today) =>
    rollingStage({ dueDate: "2026-12-05", today, windowDays: 14, intervalMonths: 1 });
  assert.equal(at("2026-12-19"), "due", "inside a 14-day window");
  assert.equal(at("2026-12-20"), "overdue");
  assert.equal(at("2027-01-05"), "cost-a-cycle", "one calendar month on");
});

test("rollingStage is null without the dates it needs", () => {
  assert.equal(rollingStage({ today: "2026-12-05", intervalDays: 7 }), null);
  assert.equal(rollingStage({ dueDate: "2026-12-05", intervalDays: 7 }), null);
});

// --- cycle counting ----------------------------------------------------------

test("cycles done against cycles expected", () => {
  // Replaces on-time/late/missed: a rolling chore floats by design, so the only
  // real question is whether it happened often enough.
  const done = ["2026-11-02", "2026-11-09", "2026-11-17", "2026-11-23", "2026-11-30"];
  const r = cyclesDoneVsExpected(done, { intervalDays: 7, since: "2026-11-01", until: "2026-12-05" });
  assert.equal(r.done, 5);
  assert.equal(r.expected, 5, "35 days at 7 days a cycle");
});

test("cycle counting ignores completions outside the range", () => {
  const done = ["2026-10-01", "2026-11-10", "2026-12-20"];
  const r = cyclesDoneVsExpected(done, { intervalDays: 7, since: "2026-11-01", until: "2026-11-30" });
  assert.equal(r.done, 1);
});

test("expected is null when it cannot be computed, never a misleading zero", () => {
  assert.equal(cyclesDoneVsExpected(["2026-11-02"], { intervalDays: 7 }).expected, null, "no range");
  assert.equal(
    cyclesDoneVsExpected(["2026-11-02"], { since: "2026-11-01", until: "2026-12-01" }).expected,
    null, "no interval",
  );
});

test("expected is at least 1 over any non-empty range", () => {
  // A 3-month chore looked at over one week should read "0 of 1", not "0 of 0".
  const r = cyclesDoneVsExpected([], { intervalMonths: 3, since: "2026-12-01", until: "2026-12-07" });
  assert.equal(r.expected, 1);
  assert.equal(r.done, 0);
});

test("cycle counting handles no completions and no input at all", () => {
  assert.deepEqual(
    cyclesDoneVsExpected(null, { intervalDays: 7, since: "2026-11-01", until: "2026-11-07" }),
    { done: 0, expected: 1 },
  );
});

// --- how it reads ------------------------------------------------------------

test("describeSchedule says the clock starts at completion", () => {
  assert.match(describeSchedule(shape([], "every: 7d")), /Every 7 days from last completion/);
  assert.match(describeSchedule(shape([], "every: 3m")), /Every 3 months from last completion/);
});

test("describeSchedule reports start: as a floor, not as the anchor", () => {
  // It used to read "from 2026-08-01", which now would be a lie about where the
  // interval is counted from.
  const d = describeSchedule(shape([], "every: 7d\nstart: 2026-08-01"));
  assert.match(d, /not before 2026-08-01/);
  assert.ok(!/from 2026-08-01/.test(d), "must not claim the interval runs from the start date");
});

test("describeSchedule flags a rhythm, and stays quiet for a required day", () => {
  assert.match(describeSchedule(shape(["weekly", "monday"], "days: rhythm")), /rhythm/);
  assert.ok(!/rhythm/.test(describeSchedule(shape(["weekly", "monday"]))),
    "a required day says nothing extra");
  assert.ok(!/rhythm/.test(describeSchedule(shape(["weekly", "sunday", "tuesday", "friday"]))),
    "Prep for Cooper shape is not described as a rhythm");
});
