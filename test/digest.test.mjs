// The digest message and its action rows. Pins the Discord limits (5 rows, 25
// options) and the empty-vs-cleared distinction that would otherwise freeze the
// live digest on its last unresolved chore.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDigestMessage,
  buildAllClearMessage,
  buildDigestMenu,
  digestBytes,
  fitDigestPayload,
  DIGEST_BUDGET_BYTES,
} from "../src/discord.js";

const TODAY = "2026-10-17";
let seq = 0;
const mk = (dueDate, who, title) => ({
  id: `i${++seq}`, identifier: `CHO-${100 + seq}`, title: title || `Chore ${seq}`,
  dueDate, assignee: who ? { name: who } : null,
  url: `https://linear.app/x/${seq}`, project: { name: "House Chores" }, team: { id: "T" },
});

test("the digest states the date outright", () => {
  const m = buildDigestMessage([mk(TODAY, "Alex")], {}, TODAY, [], [], null);
  assert.match(m.content, /Sat Oct 17/, "a relative Discord timestamp is not enough");
});

test("the remaining count covers today, overdue and undated — not later this week", () => {
  const issues = [
    mk("2026-10-15", "Alex"),  // overdue
    mk(TODAY, "Alex"),         // today
    mk("2026-10-19", "Alex"),  // later this week
    mk(null, null),            // undated
  ];
  const m = buildDigestMessage(issues, {}, TODAY, [], [], null);
  assert.match(m.content, /3 left/);
});

test("the count shrinks as chores are resolved", () => {
  const all = [mk(TODAY, "Alex", "A"), mk(TODAY, "Alex", "B"), mk(TODAY, "Alex", "C")];
  assert.match(buildDigestMessage(all, {}, TODAY, [], [], null).content, /3 left/);
  assert.match(buildDigestMessage(all.slice(2), {}, TODAY, [], [], null).content, /1 left/);
});

test("all-clear is dated, green, and drops the dropdowns", () => {
  const m = buildAllClearMessage(TODAY);
  assert.match(m.content, /Sat Oct 17/);
  assert.match(m.content, /All clear/);
  assert.deepEqual(m.components, [], "nothing left to act on");
  assert.deepEqual(m.allowed_mentions.parse, [], "must not ping anyone");
});

test("all-clear carries no streak number", () => {
  // choreStreak excludes today, so a number here would read one lower than the
  // day being looked at and disagree with the widget and the recap.
  const blob = JSON.stringify(buildAllClearMessage(TODAY));
  assert.ok(!/\d+\s*clear day/.test(blob), "the column of dated check marks IS the streak");
});

test("menu rows stay within Discord's 5-row limit", () => {
  const issues = [mk(TODAY, "Alex"), mk(TODAY, "Kristal"), mk(TODAY, null)];
  const rows = buildDigestMenu(issues, []);
  assert.ok(rows.length <= 5, `got ${rows.length} rows`);
  assert.ok(rows.length >= 3);
});

test("every select caps at 25 options even with far more chores", () => {
  const many = Array.from({ length: 40 }, (_, k) => mk(TODAY, "Alex", `Chore ${k}`));
  for (const row of buildDigestMenu(many, [])) {
    const c = row.components[0];
    assert.ok(c.options.length <= 25, `${c.custom_id} had ${c.options.length}`);
    assert.ok(c.max_values <= 25);
    assert.ok(c.max_values <= c.options.length, "max_values cannot exceed the options");
  }
});

test("the digest offers no snooze row at all", () => {
  // Removed by design: do it when you can, and a missed calendar chore is late.
  const rows = buildDigestMenu([mk(TODAY, "Alex", "Dated"), mk(null, "Alex", "Undated")], []);
  const ids = rows.map((r) => r.components[0].custom_id);
  assert.ok(!ids.includes("snooze-menu"), "snooze row is back");
  assert.ok(!JSON.stringify(rows).includes("snooze"), "a snooze option value survived");
});

test("a rolling chore is not offered for cancellation", () => {
  // Cancelling one never moves its clock, so it returns the next morning.
  const rows = buildDigestMenu(
    [mk(TODAY, "Alex", "Mop"), mk(TODAY, "Alex", "Trash")], [],
    new Set(["mop"]),
  );
  const cancel = rows.map((r) => r.components[0]).find((c) => c.custom_id === "cancel-menu");
  const labels = cancel.options.map((o) => o.label).join(" ");
  assert.ok(!labels.includes("Mop"), "rolling chore offered for cancel");
  assert.ok(labels.includes("Trash"), "calendar chore must stay cancellable");
});

test("a rolling chore is still offered for done and claim", () => {
  const rows = buildDigestMenu([mk(TODAY, "Alex", "Mop")], [], new Set(["mop"]));
  const body = JSON.stringify(rows);
  assert.match(body, /done:/, "finishing it late is the point");
  assert.match(body, /claim:/, "handing it over is the other valid move");
});

test("option values are action:issueId, with no repeated team id", () => {
  // The team id used to be a third part: the same UUID on every option of every
  // row, which helped push the message past Discord's total size cap.
  const rows = buildDigestMenu([mk(TODAY, "Alex", "X")], []);
  for (const row of rows) {
    for (const o of row.components[0].options) {
      const parts = o.value.split(":");
      assert.equal(parts.length, 2, `${o.value} should be action:issueId`);
      assert.ok(["done", "cancel", "claim"].includes(parts[0]), parts[0]);
    }
  }
});

test("options carry no description — the embed above already says it", () => {
  const rows = buildDigestMenu([mk(TODAY, "Alex", "X")], []);
  for (const row of rows) {
    for (const o of row.components[0].options) {
      assert.equal(o.description, undefined, `${o.value} still has a description`);
    }
  }
});

test("a row with nothing to offer is omitted rather than sent empty", () => {
  // only unassigned work: nothing to mark done, nothing to cancel
  const rows = buildDigestMenu([mk(null, null, "Unowned")], []);
  const ids = rows.map((r) => r.components[0].custom_id);
  assert.ok(ids.includes("claim-menu"));
  assert.ok(!ids.includes("actions-menu"), "Discord rejects an empty select");
});

test("the embed description stays inside Discord's 4000-char limit", () => {
  const many = Array.from({ length: 120 }, (_, k) =>
    mk(TODAY, k % 2 ? "Alex" : "Kristal", `A fairly long chore title number ${k}`));
  const m = buildDigestMessage(many, {}, TODAY, [], [], null);
  assert.ok(m.embeds[0].description.length <= 4000, m.embeds[0].description.length);
});

test("the digest never leaks the private leisure tracker", () => {
  const m = buildDigestMessage([mk(TODAY, "Alex")], {}, TODAY, [], [], null);
  assert.ok(!/leisure/i.test(JSON.stringify(m)));
});

// --- size: the regression that silently stopped the digest posting ------------
test("a busy day fits inside the Discord size budget", () => {
  // 15 chores is a real day and is what got rejected at 13,374 bytes.
  const issues = Array.from({ length: 15 }, (_, k) =>
    mk(k % 3 === 0 ? "2026-10-15" : TODAY, k % 2 ? "Alex" : "Kristal",
       `A realistically long chore title ${k}`));
  const msg = buildDigestMessage(issues, {}, TODAY, [], [], null);
  const payload = { ...msg, components: buildDigestMenu(issues, []) };
  assert.ok(
    digestBytes(payload) <= DIGEST_BUDGET_BYTES,
    `${digestBytes(payload)}B exceeds the ${DIGEST_BUDGET_BYTES}B budget`,
  );
});

test("sections are included by default and omitted only when asked", () => {
  const issues = [mk(TODAY, "Alex", "Today"), mk("2026-10-19", "Alex", "Later")];
  const anytime = [{ title: "Patch driveway", url: "u", createdAt: "2026-01-01" }];

  const full = buildDigestMessage(issues, {}, TODAY, [], anytime, null);
  assert.match(full.embeds[0].description, /Anytime/);
  assert.match(full.embeds[0].description, /Upcoming/);

  const noAnytime = buildDigestMessage(issues, {}, TODAY, [], anytime, null, { includeAnytime: false });
  assert.ok(!/Anytime/.test(noAnytime.embeds[0].description));
  assert.match(noAnytime.embeds[0].description, /Upcoming/, "upcoming survives the first cut");

  const minimal = buildDigestMessage(issues, {}, TODAY, [], anytime, null, {
    includeAnytime: false, includeUpcoming: false,
  });
  assert.ok(!/Anytime/.test(minimal.embeds[0].description));
  assert.ok(!/Upcoming/.test(minimal.embeds[0].description));
  assert.match(minimal.embeds[0].description, /Today/, "today is never shed");
});

test("shedding sections makes the payload strictly smaller", () => {
  const issues = Array.from({ length: 12 }, (_, k) => mk(k < 6 ? TODAY : "2026-10-19", "Alex", `Chore ${k}`));
  const anytime = [{ title: "Patch driveway", url: "u", createdAt: "2026-01-01" }];
  const size = (o) => digestBytes(buildDigestMessage(issues, {}, TODAY, [], anytime, null, o));
  const full = size({});
  const noAny = size({ includeAnytime: false });
  const least = size({ includeAnytime: false, includeUpcoming: false });
  assert.ok(noAny < full, "dropping Anytime must shrink it");
  assert.ok(least < noAny, "dropping Upcoming must shrink it further");
});

test("fitDigestPayload leaves a payload under budget untouched", () => {
  const msg = buildDigestMessage([mk(TODAY, "Alex")], {}, TODAY, [], [], null);
  const payload = { ...msg, components: buildDigestMenu([mk(TODAY, "Alex")], []) };
  const r = fitDigestPayload(payload);
  assert.deepEqual(r.dropped, []);
  assert.equal(r.trimmedTo, null);
  assert.equal(r.payload, payload, "must be the same object, not a rebuild");
});

test("fitDigestPayload sheds dropdowns, and never the Mark done row", () => {
  const many = Array.from({ length: 25 }, (_, k) =>
    mk(TODAY, "Alex", `An extremely long chore title used to blow the size budget ${k}`));
  const msg = buildDigestMessage(many, {}, TODAY, [], [], null);
  const payload = { ...msg, components: buildDigestMenu(many, []) };
  const before = digestBytes(payload);

  // A budget above the embed floor (fitDigestPayload only sheds COMPONENTS —
  // the embed is the caller's job, via the includeAnytime/includeUpcoming
  // levels) but below the full payload, so shedding is actually exercised.
  // The achievable floor is the embed plus one trimmed "Mark done" row, so the
  // budget has to leave room for that much.
  const embedFloor = digestBytes({ ...msg, components: [] });
  const budget = embedFloor + 1000;
  const r = fitDigestPayload(payload, budget);

  assert.ok(r.bytes < before, `expected shrinkage, got ${before}B -> ${r.bytes}B`);
  assert.ok(r.bytes <= budget, `${r.bytes}B still over the ${budget}B budget`);
  assert.ok(r.dropped.length > 0, "something should have been shed");
  const left = r.payload.components.map((c) => c.components[0].custom_id);
  assert.ok(left.includes("actions-menu"), "Mark done must never be dropped");
  assert.ok(!r.dropped.includes("actions-menu"));
});

test("the embed can never alone exceed the budget, so a fit is always reachable", () => {
  // buildDigestMessage caps the description at 4000 chars; that plus a minimal
  // component set has to leave room, or fitDigestPayload could not succeed.
  const many = Array.from({ length: 200 }, (_, k) =>
    mk(TODAY, k % 2 ? "Alex" : "Kristal", `A very long chore title to pad the embed out ${k}`));
  const msg = buildDigestMessage(many, {}, TODAY, [], [], null);
  const floor = digestBytes({ ...msg, components: [] });
  assert.ok(
    floor < DIGEST_BUDGET_BYTES,
    `embed floor ${floor}B leaves no room under the ${DIGEST_BUDGET_BYTES}B budget`,
  );
});

// --- a finished person must not vanish ----------------------------------------
// Completing everything used to remove the heading entirely, which reads as
// "their chores never generated" rather than "they are done". That ambiguity is
// what this whole block exists to prevent.
const done = (title, dueDate, who, when, how = "completedAt") => ({
  id: `r${++seq}`, identifier: `CHO-${300 + seq}`, title, dueDate,
  assignee: who ? { name: who } : null, url: "u", team: { id: "T" },
  completedAt: how === "completedAt" ? when : null,
  canceledAt: how === "canceledAt" ? when : null,
});

test("someone who cleared everything keeps their heading, marked done", () => {
  const issues = [mk(TODAY, "Kristal", "Litterbox")]; // only Kristal has work left
  const resolved = [
    done("Trash", TODAY, "Alex", "2026-10-17T18:00:00Z"),
    done("Mop", TODAY, "Alex", "2026-10-17T19:00:00Z"),
  ];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, { resolved }).embeds[0].description;
  assert.match(d, /\*\*Alex\*\*/, "Alex must still appear");
  assert.match(d, /All done — 2 cleared today/);
  assert.match(d, /\*\*Kristal\*\*/);
  assert.match(d, /Litterbox/);
});

test("without the fix the person is simply absent", () => {
  // Same data, no resolved list: this is the old behaviour, kept as a contrast
  // so the test above cannot pass for the wrong reason.
  const issues = [mk(TODAY, "Kristal", "Litterbox")];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null).embeds[0].description;
  assert.ok(!/\*\*Alex\*\*/.test(d));
});

test("a chore cleared on an earlier day does not count as today's progress", () => {
  // Due last Tuesday, finished last Tuesday: history, not progress.
  const resolved = [done("Old thing", "2026-10-13", "Alex", "2026-10-13T18:00:00Z")];
  const d = buildDigestMessage([mk(TODAY, "Kristal")], {}, TODAY, [], [], null, { resolved })
    .embeds[0].description;
  assert.ok(!/\*\*Alex\*\*/.test(d), "stale completions must not resurrect a heading");
});

test("an overdue chore cleared TODAY does count", () => {
  const resolved = [done("Late thing", "2026-10-14", "Alex", "2026-10-17T18:00:00Z")];
  const d = buildDigestMessage([mk(TODAY, "Kristal")], {}, TODAY, [], [], null, { resolved })
    .embeds[0].description;
  assert.match(d, /\*\*Alex\*\*/);
  assert.match(d, /1 cleared today/);
});

test("a cancelled chore counts as cleared, dated by canceledAt", () => {
  // Cancelled issues have no completedAt, so without canceledAt there would be
  // no way to tell one cancelled today from one cancelled last week.
  const resolved = [done("Dropped", TODAY, "Alex", "2026-10-17T18:00:00Z", "canceledAt")];
  const d = buildDigestMessage([mk(TODAY, "Kristal")], {}, TODAY, [], [], null, { resolved })
    .embeds[0].description;
  assert.match(d, /\*\*Alex\*\*/);
  assert.match(d, /1 cleared today/);
});

test("evening completions are dated in Eastern, not UTC", () => {
  // 01:30Z on the 18th is 9:30pm Eastern on the 17th — still today's work.
  const resolved = [done("Evening", TODAY, "Alex", "2026-10-18T01:30:00Z")];
  const d = buildDigestMessage([mk(TODAY, "Kristal")], {}, TODAY, [], [], null, { resolved })
    .embeds[0].description;
  assert.match(d, /1 cleared today/);
});

test("someone with work left still shows their outstanding items, not a done banner", () => {
  const issues = [mk(TODAY, "Alex", "Still to do")];
  const resolved = [done("Finished one", TODAY, "Alex", "2026-10-17T18:00:00Z")];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, { resolved }).embeds[0].description;
  assert.match(d, /Still to do/);
  assert.ok(!/All done/.test(d), "partially done is not done");
});

test("resolved work never leaks into the action dropdowns", () => {
  // The menus are built from the outstanding list only; a finished chore must
  // not be offerable as 'mark done' again.
  const rows = buildDigestMenu([mk(TODAY, "Kristal", "Litterbox")], []);
  const values = rows.flatMap((r) => r.components[0].options.map((o) => o.label));
  assert.ok(!values.some((v) => /Trash|Mop/.test(v)));
});


// The digest shows AGE, not lateness.
//
// It used to render "3 days late" and "2 days left" under Past due / Today
// headings. That framing asked a question this household cannot answer: almost
// nothing here has a real deadline, so a precise lateness figure was both
// unquantifiable and beside the point, and a Past due section that fired the
// morning after a due date taught you to ignore the section.
//
// What decides what to do next is how long something has been sitting. So:
// one list per person, each line carrying the date the chore landed, oldest
// first. The windows still exist and still govern sweeping and the embed
// colour — they just stopped being rendered. Window ARITHMETIC is tested in
// test/window.test.mjs; these tests cover what the digest says.
const windowMap = (pairs) => new Map(pairs.map(([t, n]) => [t.toLowerCase(), n]));

test("every chore carries how long it has been sitting, not its date", () => {
  // Kristal, 2026-12-10: she reads "4 days late" and knows what to do with it;
  // "Oct 13" made her work out the subtraction every morning.
  const d = buildDigestMessage([mk("2026-10-13", "Alex", "Mop")], {}, TODAY, [], [], null, {}).embeds[0]
    .description;
  assert.match(d, /• \[Mop\]\([^)]*\) — 4 days late/);
  assert.ok(!/Oct 13/.test(d), "and the date itself is gone from the line");
});

test("chores are ordered most urgent first, and the window counts", () => {
  // This REVERSES the old rule. Oldest-due-first was right while the line
  // showed a date; now that it shows a countdown, the column has to be sorted
  // by the countdown or it reads as unsorted. A generous window on the oldest
  // chore is no longer "not a judgement about age" — it is the number printed
  // on the line, so it must drive the position too.
  const issues = [
    mk("2026-10-14", "Alex", "Middle"),
    mk("2026-10-09", "Alex", "Slack"), // oldest, but a 30-day window
    mk("2026-10-15", "Alex", "Newest"),
  ];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Slack", 30]]),
  }).embeds[0].description;
  const at = (t) => d.indexOf(t);
  assert.ok(at("Middle") < at("Newest"), "both missed: the later-missed one is less late");
  assert.ok(at("Newest") < at("Slack"), "and a chore still inside its window comes after both");
});

test("among missed chores the most overdue leads", () => {
  const issues = [
    mk("2026-10-14", "Alex", "Recent"),
    mk("2026-10-01", "Alex", "Ancient"),
    mk("2026-10-10", "Alex", "Older"),
  ];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {}).embeds[0].description;
  const at = (t) => d.indexOf(t);
  assert.ok(at("Ancient") < at("Older"), "16 days late above 7");
  assert.ok(at("Older") < at("Recent"), "7 days late above 3");
});

test("among chores still in their windows the least slack leads", () => {
  // Both land today. The one with no window has only today; the other has a
  // week. Ordering by due date alone cannot tell them apart.
  const issues = [mk(TODAY, "Alex", "Roomy"), mk(TODAY, "Alex", "Tight")];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Roomy", 7]]),
  }).embeds[0].description;
  assert.ok(d.indexOf("Tight") < d.indexOf("Roomy"));
});

test("a missed chore always outranks a live one", () => {
  const issues = [mk(TODAY, "Alex", "DueNow"), mk("2026-10-16", "Alex", "Missed")];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {}).embeds[0].description;
  assert.ok(d.indexOf("Missed") < d.indexOf("DueNow"), "1 day late above today");
});

test("equal urgency falls back to date then title, so re-runs match", () => {
  // Nothing about Linear's return order may leak into the digest, or two runs
  // a second apart render differently and the dedupe-by-content check breaks.
  const a = buildDigestMessage(
    [mk("2026-10-13", "Alex", "Bravo"), mk("2026-10-13", "Alex", "Alpha")],
    {}, TODAY, [], [], null, {},
  ).embeds[0].description;
  const b = buildDigestMessage(
    [mk("2026-10-13", "Alex", "Alpha"), mk("2026-10-13", "Alex", "Bravo")],
    {}, TODAY, [], [], null, {},
  ).embeds[0].description;
  // `mk` stamps a fresh id per call, so compare the ORDER rather than the
  // whole string, which carries those ids in its links.
  const order = (d) => [...d.matchAll(/\[(Alpha|Bravo)\]/g)].map((m) => m[1]);
  assert.deepEqual(order(a), ["Alpha", "Bravo"]);
  assert.deepEqual(order(b), order(a), "input order must not reach the render");
});

test("a chore inside its window counts down, one past it counts up", () => {
  // The two phrases mean different things and both are true. "Left" is
  // windowLeft -- the days before this is scored a miss. "Late" is days past
  // the due date, once the window has closed.
  const issues = [
    mk("2026-10-09", "Alex", "Old"), // 8 days past, no window
    mk("2026-10-14", "Alex", "Windowed"), // window closes Oct 19
  ];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Windowed", 5]]),
  }).embeds[0].description;
  assert.match(d, /\[Old\]\([^)]*\) — 8 days late/);
  assert.match(d, /\[Windowed\]\([^)]*\) — 3 days left/);
  // And the two land under different headings: the window, not the due date,
  // is what separates "you have missed this" from "you can still do this".
  assert.ok(d.indexOf("Past due") < d.indexOf("Old"), "the missed one is under Past due");
  assert.ok(d.indexOf("Today") < d.indexOf("Windowed"), "the in-window one is under Today");
  assert.ok(d.indexOf("Old") < d.indexOf("Today"), "and Past due comes first");
});

test("the headings are the same split the embed colour reads", () => {
  // Past due / Today is overdue / todayish, which is also what picks the bar
  // colour. If the two ever came apart the digest could show a red bar with
  // nothing under Past due.
  const inside = buildDigestMessage([mk("2026-10-14", "Alex", "W")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["W", 5]]),
  }).embeds[0];
  assert.ok(!/Past due/.test(inside.description), "in-window chore must not head a Past due list");
  const outside = buildDigestMessage([mk("2026-10-01", "Alex", "W")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["W", 5]]),
  }).embeds[0];
  assert.match(outside.description, /Past due/);
  assert.notEqual(inside.color, outside.color);
});

test("an empty bucket gets no heading", () => {
  // "Past due" with nothing under it reads for a second as though something
  // is wrong.
  const d = buildDigestMessage([mk(TODAY, "Alex", "Trash")], {}, TODAY, [], [], null, {}).embeds[0]
    .description;
  assert.ok(!/Past due/.test(d), "nothing is past due");
  assert.match(d, /Today/);
});

test("an undated chore sits under Today, not under Past due", () => {
  // It has no date to be past, and leaving it headingless would put it in
  // whichever section happened to render last.
  const d = buildDigestMessage(
    [mk(null, "Alex", "Undated"), mk("2026-10-01", "Alex", "Missed")], {}, TODAY, [], [], null, {},
  ).embeds[0].description;
  assert.ok(d.indexOf("Today") < d.indexOf("Undated"));
});

test("urgency order still runs inside each section", () => {
  const issues = [
    mk("2026-10-14", "Alex", "LessLate"),
    mk("2026-10-01", "Alex", "MoreLate"),
    mk(TODAY, "Alex", "Roomy"),
    mk(TODAY, "Alex", "Tight"),
  ];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Roomy", 7]]),
  }).embeds[0].description;
  const at = (t) => d.indexOf(t);
  assert.ok(at("MoreLate") < at("LessLate"), "most overdue leads Past due");
  assert.ok(at("Tight") < at("Roomy"), "least slack leads Today");
  assert.ok(at("LessLate") < at("Tight"), "and the sections do not interleave");
});

test("a chore due today says so rather than counting anything", () => {
  const d = buildDigestMessage([mk(TODAY, "Alex", "Trash")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Trash", 3]]),
  }).embeds[0].description;
  assert.match(d, /\[Trash\]\([^)]*\) — today/);
  assert.ok(!/days? left/.test(d), "'3 days left' on the day it lands reads as slack");
});

test("one day is singular in both directions", () => {
  const late = buildDigestMessage([mk("2026-10-16", "Alex", "Mop")], {}, TODAY, [], [], null, {})
    .embeds[0].description;
  assert.match(late, /— 1 day late/);
  const left = buildDigestMessage([mk("2026-10-16", "Alex", "Mop")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Mop", 1]]),
  }).embeds[0].description;
  assert.match(left, /— 1 day left/);
});

test("the person's heading carries the outstanding count", () => {
  const issues = [mk("2026-10-13", "Alex", "Mop"), mk("2026-10-15", "Alex", "Trash")];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {}).embeds[0].description;
  assert.match(d, /\*\*Alex\*\* — 2 chores/);
});

test("one outstanding chore is singular", () => {
  const d = buildDigestMessage([mk("2026-10-13", "Alex", "Mop")], {}, TODAY, [], [], null, {}).embeds[0]
    .description;
  assert.match(d, /\*\*Alex\*\* — 1 chore(?!s)/);
});

test("an undated chore sorts last, not first", () => {
  // No date means no age to rank by. Sorting it as the beginning of time would
  // park it permanently at the top of the list.
  const issues = [mk(null, "Alex", "Undated"), mk("2026-10-13", "Alex", "Dated")];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {}).embeds[0].description;
  assert.ok(d.indexOf("Dated") < d.indexOf("Undated"));
  const line = d.split(String.fromCharCode(10)).find((l) => l.includes("Undated"));
  assert.ok(!/—/.test(line), "and carries no date separator");
});

test("the day count does not drift across a DST change", () => {
  // Nov 1 2026 is the fall-back date, so Oct 31 -> Nov 2 spans a 25-hour day.
  // Counting in hours would make that 2.04 days and floor or round it wrong;
  // the count comes from ymd parts via daysBetweenYmd instead.
  const d = buildDigestMessage([mk("2026-10-31", "Alex", "Mop")], {}, "2026-11-02", [], [], null, {})
    .embeds[0].description;
  assert.match(d, /— 2 days late/);
});

test("a window still drives the embed colour even though it is not rendered", () => {
  // The window stopped being displayed; it did not stop meaning anything. A
  // chore inside its window must not turn the bar red.
  const inside = buildDigestMessage([mk("2026-10-14", "Alex", "Windowed")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Windowed", 5]]),
  }).embeds[0];
  const outside = buildDigestMessage([mk("2026-10-01", "Alex", "Windowed")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Windowed", 5]]),
  }).embeds[0];
  assert.notEqual(inside.color, outside.color, "inside its window is not the overdue colour");
});

test("a future chore stays in upcoming rather than joining the list", () => {
  // Upcoming is a preview of work NOT yet assigned to you. Only what has
  // actually landed belongs in the dated list.
  const issues = [mk("2026-10-13", "Alex", "Landed"), mk("2026-10-19", "Alex", "Later")];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {}).embeds[0].description;
  assert.match(d, /Upcoming/);
  assert.match(d, /\*\*Alex\*\* — 1 chore(?!s)/, "the future one is not counted as outstanding");
  assert.ok(d.indexOf("Landed") < d.indexOf("Upcoming"), "the dated list comes first");
});

test("grace is matched case-insensitively on the title", () => {
  const d = buildDigestMessage([mk("2026-10-16", "Alex", "PREP For COOPER")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["prep for cooper", 2]]),
  }).embeds[0].description;
  assert.ok(!/Past due/.test(d));
});

// --- `both` label: one chore, both people ------------------------------------
// Linear allows a single assignee, so "for both of us" cannot live in the
// assignee field. Assigning the bot user instead would have invented a third
// household member needing suppression in the recap, dashboard, effort split
// and streaks. A label costs nothing outside this render.
const MEMBERS = ["Alex", "Kristal"];
const shared = (dueDate, title) => ({
  id: `s${++seq}`, identifier: `CHO-${500 + seq}`, title, dueDate,
  assignee: null, url: "u", team: { id: "T" },
  labels: { nodes: [{ name: "both" }] },
});

test("a both-labelled chore appears under every member, not under Unassigned", () => {
  const d = buildDigestMessage([shared(TODAY, "Open enrollment")], {}, TODAY, [], [], null, {
    members: MEMBERS,
  }).embeds[0].description;
  assert.match(d, /\*\*Alex\*\*/);
  assert.match(d, /\*\*Kristal\*\*/);
  assert.ok(!/\*\*Unassigned\*\*/.test(d), "it belongs to both of us, not to nobody");
  assert.equal((d.match(/Open enrollment/g) || []).length, 2, "listed once per person");
});

test("it @-mentions both people", () => {
  const m = buildDigestMessage([shared(TODAY, "Open enrollment")], {}, TODAY, [], [], null, {
    members: MEMBERS,
  });
  assert.match(m.content, /Alex — 1/);
  assert.match(m.content, /Kristal — 1/);
});

test("an ordinary unassigned chore still goes to Unassigned and pings nobody", () => {
  const plain = { ...shared(TODAY, "Up for grabs"), labels: { nodes: [] } };
  const m = buildDigestMessage([plain], {}, TODAY, [], [], null, { members: MEMBERS });
  assert.match(m.embeds[0].description, /\*\*Unassigned\*\*/);
  assert.ok(!/Alex —/.test(m.content), "nobody owns it, so there is nobody to tell");
});

test("claiming wins: once assigned it renders for that person only", () => {
  // The label is stale after a claim, and must not override the deliberate owner.
  const claimed = { ...shared(TODAY, "Open enrollment"), assignee: { name: "Kristal" } };
  const d = buildDigestMessage([claimed], {}, TODAY, [], [], null, { members: MEMBERS })
    .embeds[0].description;
  assert.match(d, /\*\*Kristal\*\*/);
  assert.ok(!/\*\*Alex\*\*/.test(d), "a claim is an explicit 'I will handle this'");
  assert.equal((d.match(/Open enrollment/g) || []).length, 1);
});

test("a member whose only work is shared still gets a heading", () => {
  const d = buildDigestMessage(
    [shared(TODAY, "Open enrollment"), mk(TODAY, "Alex", "Alex's own thing")],
    {}, TODAY, [], [], null, { members: MEMBERS },
  ).embeds[0].description;
  assert.match(d, /\*\*Kristal\*\*/, "Kristal has nothing but the shared chore");
  assert.match(d, /Alex's own thing/);
});

test("without a member list it falls back to Unassigned rather than vanishing", () => {
  // ROTATION_MEMBERS unset must not silently drop the chore from the digest.
  const d = buildDigestMessage([shared(TODAY, "Open enrollment")], {}, TODAY, [], [], null)
    .embeds[0].description;
  assert.match(d, /\*\*Unassigned\*\*/);
  assert.match(d, /Open enrollment/);
});

test("the label is matched case-insensitively", () => {
  const upper = { ...shared(TODAY, "X"), labels: { nodes: [{ name: "BOTH" }] } };
  const d = buildDigestMessage([upper], {}, TODAY, [], [], null, { members: MEMBERS })
    .embeds[0].description;
  assert.match(d, /\*\*Alex\*\*/);
  assert.match(d, /\*\*Kristal\*\*/);
});

test("a shared chore is offered once in the dropdowns, not once per person", () => {
  // The menus are built from the issue list, which has one entry — duplicating
  // it would let the same chore be ticked twice.
  const rows = buildDigestMenu([shared(TODAY, "Open enrollment")], []);
  for (const row of rows) {
    const labels = row.components[0].options.map((o) => o.label);
    assert.equal(labels.filter((l) => l.includes("Open enrollment")).length, 1, row.components[0].custom_id);
  }
});

// --- weekdays on chores that are due ON a given day -------------------------
// Three "Prep for Cooper" lines a bare date apart are unreadable. The weekday
// only goes on chores whose template names weekdays: on a monthly or rolling
// chore it would imply a day that does not matter.

test("a weekday-scheduled chore shows its weekday in the digest", () => {
  const m = buildDigestMessage(
    [mk("2026-10-13", "Alex", "Prep for Cooper"), mk("2026-10-16", "Alex", "Prep for Cooper")],
    {}, TODAY, [], [], null,
    { weekdayTitles: new Set(["prep for cooper"]) },
  );
  const body = JSON.stringify(m);
  // The weekday stays because on these the day IS the requirement; the
  // countdown is what tells the two queued copies apart from each other.
  assert.match(body, /Tue · 4 days late/, "Oct 13 2026 is a Tuesday");
  assert.match(body, /Fri · 1 day late/, "Oct 16 2026 is a Friday");
});

test("a chore not tied to a weekday gets the phrase with no weekday", () => {
  const m = buildDigestMessage(
    [mk("2026-10-13", "Alex", "Mop")], {}, TODAY, [], [], null,
    { weekdayTitles: new Set(["prep for cooper"]) },
  );
  const body = JSON.stringify(m);
  assert.match(body, /Mop\]\([^)]*\) — 4 days late/);
  assert.ok(!/(Mon|Tue|Wed|Thu|Fri|Sat|Sun) ·/.test(body), "no weekday on a monthly chore");
});

test("no weekday map at all still renders dates", () => {
  // The lookup is best-effort: if buildDefs fails, windowByTitle already
  // degrades to "due date is the deadline" and this must degrade the same way
  // rather than throwing inside the daily digest.
  const m = buildDigestMessage([mk("2026-10-13", "Alex", "Prep for Cooper")], {}, TODAY, [], [], null, {});
  assert.match(JSON.stringify(m), /4 days late/);
});

test("the weekday is right on a DST change day", () => {
  // Nov 1 2026 is both a Sunday and the fall-back date. The day name comes
  // from window.js's dowOfYmd, so this is really pinning that the digest keeps
  // using the shared helper instead of a local Date round-trip.
  const m = buildDigestMessage(
    [mk("2026-11-01", "Alex", "Prep for Cooper")], {}, "2026-11-02", [], [], null,
    { weekdayTitles: new Set(["prep for cooper"]) },
  );
  assert.match(JSON.stringify(m), /Sun · 1 day late/, "Nov 1 2026 is a Sunday, and a DST change day");
});
