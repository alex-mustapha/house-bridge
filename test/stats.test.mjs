// The weekly recap. Two things are pinned hard: cancelled work is its own
// outcome (it used to fall through the !completedAt branch and be scored as a
// MISS, deflating the ratio and naming deliberate cancellations under "what
// slipped"), and the window is the finished week ending yesterday.
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeStats } from "../src/stats.js";

const NOW = new Date("2026-10-17T16:00:00Z"); // Saturday
const ymd = (n) => new Date(Date.UTC(2026, 9, 17 - n)).toISOString().slice(0, 10);

let seq = 0;
// outcome: "on_time" | "late:N" | "missed" | "canceled"
const mk = (dayAgo, who, outcome, title) => {
  const due = ymd(dayAgo);
  const i = {
    identifier: `CHO-${++seq}`, title: title || `Chore ${seq}`, dueDate: due,
    assignee: who ? { name: who } : null, completedAt: null, state: { type: "completed" },
  };
  if (outcome === "missed") i.state = { type: "started" };
  else if (outcome === "canceled") i.state = { type: "canceled" };
  else {
    const late = outcome.startsWith("late") ? Number(outcome.split(":")[1]) : 0;
    const [y, m, d] = due.split("-").map(Number);
    i.completedAt = new Date(Date.UTC(y, m - 1, d + late, 20)).toISOString();
  }
  return i;
};

test("window is the finished week ending yesterday — today is excluded", () => {
  const s = computeStats([mk(0, "Alex", "missed"), mk(1, "Alex", "on_time")], NOW);
  assert.equal(s.window.to, ymd(1), "ends yesterday");
  assert.equal(s.window.from, ymd(7));
  assert.equal(s.household.total, 1, "today's chore must not be in the window");
});

test("a CANCELLED chore is not a miss", () => {
  const s = computeStats([mk(2, "Alex", "canceled")], NOW);
  assert.equal(s.household.canceled, 1);
  assert.equal(s.household.missed, 0, "cancelled must never be scored as missed");
  assert.equal(s.household.counted, 0, "and must be outside the on-time denominator");
  assert.equal(s.household.onTimePct, null, "nothing scoreable means no percentage");
  assert.deepEqual(s.missed, [], "and must not appear in 'what slipped'");
});

test("cancelling cannot inflate the on-time rate", () => {
  const clean = computeStats([mk(2, "Alex", "on_time"), mk(3, "Alex", "missed")], NOW);
  const withCancel = computeStats(
    [mk(2, "Alex", "on_time"), mk(3, "Alex", "missed"), mk(4, "Alex", "canceled")], NOW,
  );
  assert.equal(clean.household.onTimePct, 50);
  assert.equal(withCancel.household.onTimePct, 50, "a cancellation must not move the rate");
  assert.equal(withCancel.household.total, 3, "but it still counts toward volume");
});

test("on-time / late / missed are tallied distinctly", () => {
  const s = computeStats(
    [mk(2, "Alex", "on_time"), mk(3, "Alex", "late:2"), mk(4, "Alex", "missed")], NOW,
  );
  assert.equal(s.household.onTime, 1);
  assert.equal(s.household.late, 1);
  assert.equal(s.household.missed, 1);
  assert.equal(s.household.done, 2, "late still counts as done");
  assert.equal(s.household.onTimePct, 33);
});

test("lateness carries magnitude and names the worst offender", () => {
  const s = computeStats(
    [mk(2, "Alex", "late:1"), mk(3, "Alex", "late:9", "Nero bath")], NOW,
  );
  assert.equal(s.household.avgLate, 5);
  assert.equal(s.household.worst.title, "Nero bath");
  assert.equal(s.household.worst.daysLate, 9);
});

test("unassigned work counts for the household but not for a person", () => {
  const s = computeStats([mk(2, null, "missed", "Recycling"), mk(3, "Alex", "on_time")], NOW);
  assert.equal(s.household.total, 2);
  assert.deepEqual(s.people.map((p) => p.name), ["Alex"]);
  assert.ok(s.missed.some((m) => m.who === "Unassigned"), "still named in what slipped");
});

test("the trend compares against the week before", () => {
  const cur = [mk(2, "Alex", "on_time"), mk(3, "Alex", "on_time")];
  const prev = [mk(9, "Alex", "missed"), mk(10, "Alex", "on_time")];
  const s = computeStats([...cur, ...prev], NOW);
  assert.equal(s.household.onTimePct, 100);
  assert.equal(s.household.prevOnTimePct, 50);
  assert.equal(s.household.delta, 50);
});

test("chronic offenders are surfaced from the wider history", () => {
  const s = computeStats(
    [mk(3, "Alex", "missed", "Clean the kitchen"),
     mk(12, "Alex", "missed", "Clean the kitchen"),
     mk(25, "Alex", "missed", "Clean the kitchen"),
     mk(4, "Alex", "missed", "One-off")], NOW,
  );
  assert.equal(s.chronic[0].title, "Clean the kitchen");
  assert.equal(s.chronic[0].n, 3);
  assert.ok(!s.chronic.some((c) => c.title === "One-off"), "a single miss is not chronic");
});

test("an empty history does not throw", () => {
  const s = computeStats([], NOW);
  assert.deepEqual(s.people, []);
  assert.equal(s.household.total, 0);
  assert.deepEqual(s.missed, []);
});

test("per-person figures are independent", () => {
  const s = computeStats(
    [mk(2, "Alex", "on_time"), mk(3, "Alex", "on_time"),
     mk(2, "Kristal", "missed"), mk(3, "Kristal", "on_time")], NOW,
  );
  const by = Object.fromEntries(s.people.map((p) => [p.name, p]));
  assert.equal(by.Alex.onTimePct, 100);
  assert.equal(by.Kristal.onTimePct, 50);
});

// --- completion windows -------------------------------------------------------
// The recap used to measure lateness from the due date while the digest
// measured it from the end of the window. Of 146 outcomes stored as `late` on
// 2026-12-05, 82 had been finished inside their own window — Laundry read 20%
// on time when it was really ~93%. One definition now, in src/window.js.
const winMap = (pairs) => new Map(pairs.map(([t, n]) => [t.toLowerCase(), n]));

test("a completion inside its window counts as on time, not late", () => {
  const issues = [mk(5, "Alex", "late:3", "Laundry")]; // 3 days past its due date
  const naive = computeStats(issues, NOW);
  const windowed = computeStats(issues, NOW, winMap([["Laundry", 4]]));
  assert.equal(naive.household.late, 1, "without a window it reads as late");
  assert.equal(windowed.household.onTime, 1, "with a 4-day window it is on time");
  assert.equal(windowed.household.late, 0);
  assert.equal(windowed.household.onTimePct, 100);
});

test("lateness magnitude is measured from the window close", () => {
  // 3 days past a 1-day window is TWO days late, not three.
  const s = computeStats([mk(5, "Alex", "late:3", "Mop")], NOW, winMap([["Mop", 1]]));
  assert.equal(s.household.late, 1);
  assert.equal(s.household.worst.daysLate, 2);
});

test("a completion past the window close is still late", () => {
  const s = computeStats([mk(6, "Alex", "late:5", "Mop")], NOW, winMap([["Mop", 2]]));
  assert.equal(s.household.late, 1, "a window is not a free pass");
  assert.equal(s.household.worst.daysLate, 3);
});

test("no window map leaves every number exactly as it was", () => {
  // Regression guard: the map is optional and its absence must not change a
  // single count, or adding it would have rewritten history.
  const issues = [
    mk(5, "Alex", "on_time"), mk(4, "Alex", "late:2"),
    mk(3, "Kristal", "missed"), mk(2, "Kristal", "canceled"),
  ];
  const a = computeStats(issues, NOW);
  const b = computeStats(issues, NOW, new Map());
  assert.deepEqual(a.household, b.household);
});

test("a chore whose window is still open is not scored as missed", () => {
  // The failure this prevents: the recap covers the week ending yesterday, so
  // a chore due inside it with a long window would be counted as a miss while
  // it was still legitimately in progress. Giving a chore a window must not
  // manufacture a miss.
  const issues = [mk(1, "Alex", "missed", "Deep clean bathroom")];
  const naive = computeStats(issues, NOW);
  const windowed = computeStats(issues, NOW, winMap([["Deep clean bathroom", 14]]));
  assert.equal(naive.household.missed, 1, "with no window, due yesterday and undone is a miss");
  assert.equal(windowed.household.missed, 0, "with 14 days left it has not failed");
  assert.equal(windowed.household.total, 0, "and it is left out of the volume entirely");
  assert.equal(windowed.household.onTimePct, null, "so it cannot skew the percentage");
});

test("an unwindowed chore due yesterday is still a miss", () => {
  // The boundary case the `asOf = today` choice protects: a window of 0 closes
  // on the due date, so yesterday is already past it.
  const s = computeStats([mk(1, "Alex", "missed", "Trash")], NOW, winMap([["Other", 5]]));
  assert.equal(s.household.missed, 1);
});

test("a still-open window stays out of the slipped list and the chronic list", () => {
  const issues = [mk(2, "Alex", "missed", "Mop"), mk(2, "Alex", "missed", "Mop")];
  const windowed = computeStats(issues, NOW, winMap([["Mop", 10]]));
  assert.equal(windowed.missed.length, 0, "nothing named as slipped");
  assert.equal(windowed.chronic.length, 0, "and no chronic offender invented");
  const naive = computeStats(issues, NOW);
  assert.equal(naive.missed.length, 2, "but without a window both are named");
  assert.equal(naive.chronic.length, 1);
});

test("multi-per-week chores are judged at the end of their week", () => {
  // Cook Dinner is Mon/Wed/Fri, so its gap between occurrences is 2 days and a
  // fixed window can never exceed 1. `toPeriodEnd` moves the deadline to the
  // end of the week: a Thursday dinner satisfies Wednesday's slot, because the
  // week still got its three dinners.
  //
  // 2026-10-14 is a Wednesday; +2 days is Friday, inside that week.
  const due = "2026-10-14";
  const i = {
    identifier: "CHO-X", title: "Cook Dinner", dueDate: due,
    assignee: { name: "Kristal" },
    completedAt: new Date(Date.UTC(2026, 9, 16, 20)).toISOString(),
    state: { type: "completed" },
  };
  const fixed = computeStats([i], NOW, winMap([["Cook Dinner", { days: 1 }]]));
  const periodEnd = computeStats([i], NOW, winMap([["Cook Dinner", { days: 1, toPeriodEnd: true }]]));
  assert.equal(fixed.household.late, 1, "a 1-day window makes Friday late");
  assert.equal(periodEnd.household.onTime, 1, "judged at the end of the week it is on time");
});
