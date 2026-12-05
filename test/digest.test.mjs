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

test("snooze is offered for dated chores only", () => {
  const rows = buildDigestMenu([mk(TODAY, "Alex", "Dated"), mk(null, "Alex", "Undated")], []);
  const snooze = rows.map((r) => r.components[0]).find((c) => c.custom_id === "snooze-menu");
  assert.ok(snooze, "there should be a snooze row");
  assert.equal(snooze.options.length, 1, "snoozing an undated chore would invent a date");
  assert.match(snooze.options[0].label, /Dated/);
});

test("option values are action:issueId, with no repeated team id", () => {
  // The team id used to be a third part: the same UUID on every option of every
  // row, which helped push the message past Discord's total size cap.
  const rows = buildDigestMenu([mk(TODAY, "Alex", "X")], []);
  for (const row of rows) {
    for (const o of row.components[0].options) {
      const parts = o.value.split(":");
      assert.equal(parts.length, 2, `${o.value} should be action:issueId`);
      assert.ok(["done", "cancel", "claim", "snooze"].includes(parts[0]), parts[0]);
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
  assert.ok(!ids.includes("snooze-menu"), "undated, so nothing to push");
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

// --- completion windows -------------------------------------------------------
// `window: N` (formerly `grace: N`) means the chore may be done from its due
// date through N days after it, so `window: 2` gives three usable days. The
// END of that span is the deadline everywhere — see src/window.js.
//
// Past due is a pressure signal; flagging a chore with real slack the morning
// after it is due is noise that teaches you to ignore the whole section.
//
// The map accepts a plain number as shorthand for `{ days: n }`, which is what
// these tests use.
const windowMap = (pairs) => new Map(pairs.map(([t, n]) => [t.toLowerCase(), n]));

test("a chore inside its grace window is not listed as past due", () => {
  const issues = [mk("2026-10-16", "Alex", "Prep for Cooper")]; // 1 day late
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Prep for Cooper", 2]]),
  }).embeds[0].description;
  assert.ok(!/Past due/.test(d), "should not be flagged past due");
  assert.match(d, /Prep for Cooper/, "but must still be listed");
});

test("a graced chore sits under Today when the headings are shown", () => {
  // The Today heading only appears when a person also has overdue or upcoming
  // work — with one section there is nothing to disambiguate. Force both.
  const issues = [
    mk("2026-10-16", "Alex", "Graced"), // 1 day late, inside grace
    mk("2026-10-13", "Alex", "Genuinely late"), // 4 days late, no grace
    mk("2026-10-19", "Alex", "Later"),
  ];
  const d = buildDigestMessage(issues, {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Graced", 2]]),
  }).embeds[0].description;
  const todayAt = d.indexOf("Today");
  const pastAt = d.indexOf("Past due");
  assert.ok(pastAt >= 0 && todayAt > pastAt, "both headings render, past due first");
  // Graced goes below the Today heading; the genuinely late one above it.
  assert.ok(d.indexOf("Graced") > todayAt, "graced chore belongs under Today");
  assert.ok(d.indexOf("Genuinely late") < todayAt, "a real overdue chore stays in Past due");
  assert.match(d, /Past due \(1\)/, "the graced one must not inflate the past-due count");
});

test("a graced chore shows only the time remaining", () => {
  // The due date and the word "grace" were both dropped: the glyph already says
  // what the line is, and what matters operationally is how long is left.
  const d = buildDigestMessage([mk("2026-10-16", "Alex", "Prep for Cooper")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Prep for Cooper", 2]]),
  }).embeds[0].description;
  assert.match(d, /Prep for Cooper\]\([^)]*\) — 2 days left/);
  assert.ok(!/due Fri Oct 16/.test(d), "the due date is no longer restated");
  assert.ok(!/grace/.test(d), "nor the word grace");
});

test("the window counts down, then lateness counts up, with no jump", () => {
  // One continuous readout from the day the window opens to the day it closes
  // and beyond. Counting lateness from the DUE date restated the slack as
  // lateness: one day past a 3-day window used to read "4 days late".
  //
  // The final day is deliberately NOT "1 day left" — it is the deadline, so it
  // renders as a plain due-today item.
  const g = windowMap([["Thing", 3]]);
  const at = (due) =>
    buildDigestMessage([mk(due, "Alex", "Thing")], {}, TODAY, [], [], null, { windowByTitle: g })
      .embeds[0].description;
  assert.match(at(TODAY), /4 days left/, "the day it opens: the due day plus three");
  assert.match(at("2026-10-16"), /3 days left/);
  assert.match(at("2026-10-15"), /2 days left/);
  const lastDay = at("2026-10-14");
  assert.ok(!/left/.test(lastDay) && !/late/.test(lastDay), "the last day is just due today");
  assert.ok(!/Past due/.test(lastDay), "and is not past due");
  assert.match(at("2026-10-13"), /1 day late/, "the day after the window closes is day ONE late");
  assert.match(at("2026-10-11"), /3 days late/, "and it climbs from there");
});

test("a graced chore is visually marked, an ordinary one is not", () => {
  const d = buildDigestMessage(
    [mk("2026-10-16", "Alex", "Graced"), mk(TODAY, "Alex", "Ordinary")],
    {}, TODAY, [], [], null, { windowByTitle: windowMap([["Graced", 2]]) },
  ).embeds[0].description;
  const lines = d.split("\n");
  assert.match(lines.find((l) => l.includes("Graced")), /⏳/);
  assert.ok(!/⏳/.test(lines.find((l) => l.includes("Ordinary"))), "only graced items get the glyph");
});

test("grace: N gives N usable days, and the day after is past due", () => {
  const g = windowMap([["Thing", 2]]);
  const at = (due) =>
    buildDigestMessage([mk(due, "Alex", "Thing")], {}, TODAY, [], [], null, { windowByTitle: g })
      .embeds[0].description;
  assert.ok(!/Past due/.test(at("2026-10-16")), "1 day late: inside grace");
  assert.ok(!/Past due/.test(at("2026-10-15")), "2 days late: still inside grace");
  assert.match(at("2026-10-14"), /Past due/, "3 days late: past due");
});

test("lateness is measured from the end of grace, not the due date", () => {
  // 3 days past a 2-day grace is ONE day late, not three.
  const d = buildDigestMessage([mk("2026-10-14", "Alex", "Thing")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Thing", 2]]),
  }).embeds[0].description;
  assert.match(d, /1 day late/);
  assert.ok(!/3 days late/.test(d), "the grace window must not be counted as lateness");
});

test("an ungraced chore's lateness is unchanged", () => {
  const d = buildDigestMessage([mk("2026-10-14", "Alex", "Plain")], {}, TODAY, [], [], null)
    .embeds[0].description;
  assert.match(d, /3 days late/, "with no grace the due date IS the deadline");
});

test("lateness never reads as zero or negative on a graced chore", () => {
  // The subtraction is clamped: a chore that has only just exhausted its grace
  // is "1 day late", never "0 days late".
  const d = buildDigestMessage([mk("2026-10-15", "Alex", "Thing")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Thing", 1]]),
  }).embeds[0].description;
  assert.match(d, /1 day late/);
});

test("a chore without grace is past due the day after, as before", () => {
  const d = buildDigestMessage([mk("2026-10-16", "Alex", "Ungraced")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Something else", 5]]),
  }).embeds[0].description;
  assert.match(d, /Past due/);
  assert.match(d, /1 day late/);
});

test("no grace map at all leaves behaviour unchanged", () => {
  const d = buildDigestMessage([mk("2026-10-16", "Alex", "Thing")], {}, TODAY, [], [], null)
    .embeds[0].description;
  assert.match(d, /Past due/);
});

test("the window opens on the due date, so the countdown starts that day", () => {
  // This is the fix for the digest contradicting itself. It used to say "Due
  // today" on the due date and only start counting the next morning, so
  // Wednesday read as a deadline and Thursday read as "3 days left".
  //
  // `window: 3` is the due day plus three, so the due day itself shows four.
  const d = buildDigestMessage(
    [mk(TODAY, "Alex", "Thing"), mk("2026-10-19", "Alex", "Later")],
    {}, TODAY, [], [], null, { windowByTitle: windowMap([["Thing", 3], ["Later", 3]]) },
  ).embeds[0].description;
  assert.ok(!/Past due/.test(d), "a chore due today is never past due");
  assert.match(d, /Thing\]\([^)]*\) — 4 days left/, "counts from the due day inclusive");
  assert.match(d, /Upcoming/, "a future chore stays in upcoming — its window has not opened");
  const laterLine = d.split(String.fromCharCode(10)).find((l) => l.includes("Later"));
  assert.ok(!/days left/.test(laterLine), "and carries no countdown yet");
});

test("the last day of the window reads as due today, not as a countdown", () => {
  // "1 day left" and "due today" are the same statement, and the plain form is
  // the one that reads as a deadline. The glyph is reserved for days that
  // genuinely have slack after them.
  const d = buildDigestMessage([mk("2026-10-15", "Alex", "Thing")], {}, TODAY, [], [], null, {
    windowByTitle: windowMap([["Thing", 2]]),
  }).embeds[0].description;
  assert.ok(!/Past due/.test(d), "still inside the window");
  assert.ok(!/⏳/.test(d), "no glyph on the final day");
  assert.ok(!/days? left/.test(d), "and no countdown");
  assert.match(d, /• \[Thing\]/, "renders as an ordinary due-today item");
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
