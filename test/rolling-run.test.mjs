// End-to-end tests for the IMPURE half of rolling chores: runRolling's
// orchestration and the D1 create-claim.
//
// These exist because `node --check` happily accepts a ReferenceError across
// scopes — only CALLING a function finds one. The pure rules live in
// test/rolling.test.mjs; nothing there would have caught a misnamed helper or a
// bad GraphQL field inside runRolling, and this file is the first in the suite
// to drive a Linear-touching path at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runRolling } from "../src/recurring.js";
import { claimCreate, releaseCreateClaim, pruneCreateClaims } from "../src/db.js";

// --- a D1 stand-in -----------------------------------------------------------
// Enough of the binding surface to exercise INSERT OR IGNORE semantics, which
// is the whole point of the claim: `changes` is 0 when the key was already there.
function fakeDB() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      let args = [];
      const api = {
        bind: (...a) => ((args = a), api),
        run: async () => {
          if (/^CREATE TABLE/i.test(sql)) return { meta: { changes: 0 } };
          if (/^INSERT OR IGNORE/i.test(sql)) {
            const [key, at] = args;
            if (rows.has(key)) return { meta: { changes: 0 } };
            rows.set(key, at);
            return { meta: { changes: 1 } };
          }
          if (/^DELETE FROM create_claim WHERE key/i.test(sql)) {
            return { meta: { changes: rows.delete(args[0]) ? 1 : 0 } };
          }
          if (/^DELETE FROM create_claim WHERE created_at/i.test(sql)) {
            let n = 0;
            for (const [k, at] of [...rows]) if (at < args[0]) (rows.delete(k), n++);
            return { meta: { changes: n } };
          }
          return { meta: { changes: 0 } };
        },
        all: async () => ({ results: [] }),
        first: async () => null,
      };
      return api;
    },
    batch: async () => [],
  };
}

test("a claim is won once and only once", async () => {
  const env = { DB: fakeDB() };
  assert.equal(await claimCreate(env, "T::Mop@2026-12-12"), true, "first caller owns the create");
  assert.equal(await claimCreate(env, "T::Mop@2026-12-12"), false, "the racing run stands down");
  assert.equal(await claimCreate(env, "T::Mop@2026-12-26"), true, "a different date is its own claim");
});

test("a released claim can be won again", async () => {
  const env = { DB: fakeDB() };
  await claimCreate(env, "T::Mop@2026-12-12");
  await releaseCreateClaim(env, "T::Mop@2026-12-12");
  assert.equal(
    await claimCreate(env, "T::Mop@2026-12-12"),
    true,
    "a failed create, or an archived occurrence, must not wedge the date shut",
  );
});

test("without D1 the claim degrades to always-granted, never blocking", async () => {
  assert.equal(await claimCreate({}, "T::Mop@2026-12-12"), true);
  assert.equal(await claimCreate({ DB: null }, "T::Mop@2026-12-12"), true);
});

test("a claim whose write throws still grants, so generation is never stopped", async () => {
  const env = {
    DB: {
      prepare() {
        return { bind: () => ({ run: async () => { throw new Error("D1 down"); } }), run: async () => { throw new Error("D1 down"); } };
      },
    },
  };
  assert.equal(await claimCreate(env, "T::Mop@2026-12-12"), true);
});

test("pruning drops old claims and keeps recent ones", async () => {
  const env = { DB: fakeDB() };
  env.DB.rows.set("old", "2020-01-01T00:00:00.000Z");
  env.DB.rows.set("new", new Date().toISOString());
  const n = await pruneCreateClaims(env, 60);
  assert.equal(n, 1);
  assert.deepEqual([...env.DB.rows.keys()], ["new"]);
});

// --- runRolling against a stubbed Linear ------------------------------------
const TEAM = "team-1";
const TPL = (title, desc, labels = []) => ({
  title,
  description: desc,
  url: `https://linear.app/t/${title}`,
  team: { id: TEAM, key: "CHO" },
  labels: { nodes: labels.map((n, i) => ({ id: `L${i}`, name: n })) },
  assignee: null,
});

// Routes by the operation name in the query text, so a renamed GraphQL field in
// src/linear.js shows up here as an unrouted query rather than a silent pass.
function stubLinear({ templates = [], issues = [], users = [], onCreate }) {
  const calls = { created: [], queries: [] };
  globalThis.fetch = async (_url, opt) => {
    const { query, variables } = JSON.parse(opt.body);
    const name = (query.match(/(?:query|mutation)\s+(\w+)/) || [])[1] || "?";
    calls.queries.push(name);
    const data = {};
    if (name === "Templates") data.issues = { nodes: templates };
    // runWeek reads the existing occurrences through these two. Serving them
    // empty is what made the first version of the runWeek tests below pass
    // vacuously: with no spawned chores there is nothing to reconcile or sweep,
    // so removing the guards changed nothing and the tests still went green.
    else if (name === "Spawned" || name === "RecentSpawned") {
      data.issues = { nodes: issues.map((n) => ({ labels: { nodes: [] }, createdAt: n.completedAt, ...n })) };
    }
    else if (name === "RollingContext") {
      data.projects = { nodes: [{ id: "proj-1" }] };
      data.users = { nodes: users };
      data.issues = { nodes: issues };
    } else if (name === "States") {
      data.workflowStates = { nodes: [{ id: "state-todo", name: "Todo", type: "unstarted" }] };
    } else if (/issueCreate/.test(query)) {
      calls.created.push(variables);
      const r = onCreate ? onCreate(variables) : { success: true, issue: { id: "new-1", identifier: "CHO-999" } };
      data.issueCreate = r;
    } else if (/issueUpdate|issueArchive/.test(query)) {
      data.issueUpdate = { success: true };
      data.issueArchive = { success: true };
    } else {
      data.issues = { nodes: [] };
    }
    return { json: async () => ({ data }) };
  };
  return calls;
}

const ENV = () => ({
  LINEAR_API_KEY: "k",
  LINEAR_RECURRING_PROJECT: "Recurring",
  LINEAR_CHORES_PROJECT: "Chores",
  DB: fakeDB(),
});

const ymd = (n) => {
  const d = new Date(Date.now() + n * 86_400_000);
  return d.toISOString().slice(0, 10);
};

test("runRolling calls every path it needs — no cross-scope ReferenceError", async () => {
  stubLinear({ templates: [] });
  const r = await runRolling(ENV());
  assert.deepEqual(r, { created: 0, live: 0, raced: 0, waiting: 0, failed: 0 });
});

test("a rolling template with no history gets its first instance, due today", async () => {
  const calls = stubLinear({ templates: [TPL("Mop", "every: 14d")] });
  const r = await runRolling(ENV());
  assert.equal(r.created, 1);
  assert.equal(calls.created[0].input.dueDate, ymd(0), "never done -> due now, not 14 days out");
  assert.equal(calls.created[0].input.title, "Mop");
});

test("the clock starts at the last completion, not at the calendar", async () => {
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d")],
    issues: [
      {
        id: "i1",
        title: "Mop",
        dueDate: ymd(-20),
        completedAt: `${ymd(-3)}T15:00:00.000Z`,
        assignee: { id: "u1" },
        state: { type: "completed" },
      },
    ],
  });
  // A lead wide enough that this test is about the anchor, not the lead.
  const r = await runRolling({ ...ENV(), ROLLING_LEAD_DAYS: "30" });
  assert.equal(r.created, 1);
  assert.equal(calls.created[0].input.dueDate, ymd(11), "completed 3 days ago + 14 = 11 days out");
});

test("one live instance at a time — an open copy blocks a second", async () => {
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d")],
    issues: [{ id: "i1", title: "Mop", dueDate: ymd(2), completedAt: null, assignee: { id: "u1" }, state: { type: "unstarted" } }],
  });
  const r = await runRolling(ENV());
  assert.equal(r.created, 0);
  assert.equal(r.live, 1);
  assert.equal(calls.created.length, 0);
});

test("an OVERDUE instance still counts as live and is not duplicated", async () => {
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d")],
    issues: [{ id: "i1", title: "Mop", dueDate: ymd(-30), completedAt: null, assignee: { id: "u1" }, state: { type: "unstarted" } }],
  });
  const r = await runRolling(ENV());
  assert.equal(r.live, 1, "late is still the thing to do — stacking a second copy is the bug");
  assert.equal(calls.created.length, 0);
});

test("a canceled instance does NOT move the clock", async () => {
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d")],
    issues: [
      { id: "i1", title: "Mop", dueDate: ymd(-5), completedAt: null, assignee: { id: "u1" }, state: { type: "canceled" } },
    ],
  });
  const r = await runRolling(ENV());
  assert.equal(r.created, 1);
  assert.equal(
    calls.created[0].input.dueDate,
    ymd(0),
    "cancelling must not buy a fresh interval — that would be a way to never do it",
  );
});

test("rotation goes to whoever did NOT just do it", async () => {
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d")],
    users: [
      { id: "u1", name: "Alex", displayName: "alex", email: "a@x.com" },
      { id: "u2", name: "Kristal", displayName: "kristal", email: "k@x.com" },
    ],
    issues: [
      { id: "i1", title: "Mop", dueDate: ymd(-20), completedAt: `${ymd(-1)}T15:00:00.000Z`, assignee: { id: "u1" }, state: { type: "completed" } },
    ],
  });
  const env = { ...ENV(), ROTATION_MEMBERS: "Alex,Kristal", ROLLING_LEAD_DAYS: "30" };
  const r = await runRolling(env);
  assert.equal(r.created, 1);
  assert.equal(calls.created[0].input.assigneeId, "u2");
});

test("a far-future instance waits rather than parking on the board", async () => {
  const calls = stubLinear({
    templates: [TPL("HVAC filter", "every: 6m")],
    issues: [
      { id: "i1", title: "HVAC filter", dueDate: ymd(-200), completedAt: `${ymd(-1)}T15:00:00.000Z`, assignee: { id: "u1" }, state: { type: "completed" } },
    ],
  });
  const r = await runRolling(ENV());
  assert.equal(r.created, 0);
  assert.equal(r.waiting, 1, "six months on an active board burns Linear's 250-issue cap");
  assert.equal(calls.created.length, 0);
});

test("opts.title narrows the run to one chore", async () => {
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d"), TPL("Clean bathrooms", "every: 7d")],
  });
  const r = await runRolling(ENV(), { title: "Clean bathrooms" });
  assert.equal(r.created, 1);
  assert.equal(calls.created[0].input.title, "Clean bathrooms");
});

test("a calendar template is left entirely alone", async () => {
  const calls = stubLinear({ templates: [TPL("Trash", "estimate: 30m", ["weekly", "monday"])] });
  const r = await runRolling(ENV());
  assert.equal(r.created, 0);
  assert.equal(calls.created.length, 0, "runRolling must not touch anything on the calendar");
});

test("a lost claim means no create, and no duplicate", async () => {
  const calls = stubLinear({ templates: [TPL("Mop", "every: 14d")] });
  const env = ENV();
  await claimCreate(env, `${TEAM}::Mop@${ymd(0)}`); // another run got there first
  const r = await runRolling(env);
  assert.equal(r.raced, 1);
  assert.equal(calls.created.length, 0);
});

test("a failed create hands the claim back", async () => {
  stubLinear({ templates: [TPL("Mop", "every: 14d")], onCreate: () => ({ success: false }) });
  const env = ENV();
  const r = await runRolling(env);
  assert.equal(r.failed, 1);
  assert.equal(env.DB.rows.size, 0, "a transient Linear failure must not wedge the date shut");
});

test("start: is a floor on the first instance, not the anchor", async () => {
  const calls = stubLinear({ templates: [TPL("Mop", `every: 14d\nstart: ${ymd(10)}`)] });
  const r = await runRolling({ ...ENV(), ROLLING_LEAD_DAYS: "30" });
  assert.equal(r.created, 1);
  assert.equal(calls.created[0].input.dueDate, ymd(10));
});

test("one GraphQL context request serves the whole team", async () => {
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d"), TPL("Clean bathrooms", "every: 7d"), TPL("Litterbox", "every: 14d")],
  });
  await runRolling(ENV());
  const n = calls.queries.filter((q) => q === "RollingContext").length;
  assert.equal(n, 1, "three rolling chores on one team must not cost three context queries");
});

test("the lead window defers an instance, then the backstop creates it", async () => {
  const hist = [
    { id: "i1", title: "Mop", dueDate: ymd(-20), completedAt: `${ymd(-1)}T15:00:00.000Z`, assignee: { id: "u1" }, state: { type: "completed" } },
  ];
  // Completed yesterday + 14 days = 13 days out, past the 7-day lead. No live
  // instance exists in the meantime, and that is correct: nothing is due yet.
  stubLinear({ templates: [TPL("Mop", "every: 14d")], issues: hist });
  assert.equal((await runRolling(ENV())).waiting, 1);

  // Widen the lead and the same unchanged history is now in range, which is
  // what the daily backstop does as the due date approaches.
  const calls = stubLinear({ templates: [TPL("Mop", "every: 14d")], issues: hist });
  const r = await runRolling({ ...ENV(), ROLLING_LEAD_DAYS: "13" });
  assert.equal(r.created, 1);
  assert.equal(calls.created[0].input.dueDate, ymd(13));
});

test("a pinned assignee on the template beats rotation", async () => {
  const tpl = TPL("Mop", "every: 14d");
  tpl.assignee = { id: "u1", name: "Alex" };
  const calls = stubLinear({
    templates: [tpl],
    users: [
      { id: "u1", name: "Alex", displayName: "alex", email: "a@x.com" },
      { id: "u2", name: "Kristal", displayName: "kristal", email: "k@x.com" },
    ],
    issues: [
      { id: "i1", title: "Mop", dueDate: ymd(-20), completedAt: `${ymd(-1)}T15:00:00.000Z`, assignee: { id: "u1" }, state: { type: "completed" } },
    ],
  });
  const r = await runRolling({ ...ENV(), ROTATION_MEMBERS: "Alex,Kristal", ROLLING_LEAD_DAYS: "30" });
  assert.equal(r.created, 1);
  assert.equal(
    calls.created[0].input.assigneeId,
    "u1",
    "a template with an owner is not a rotation — it stays with that person even though they just did it",
  );
});

// --- runWeek must leave rolling chores entirely alone ------------------------
//
// This is the highest-risk part of the change. The calendar machinery has three
// separate chances to get a rolling chore wrong, and each one is a different
// household-visible failure:
//
//   plan      -> a second copy appears next to the live one (the pile-up)
//   reconcile -> the live one is archived overnight as a "stale copy"
//   sweep     -> the live one is archived for being overdue, which is its
//                normal state, destroying the record the next cycle counts from
test("runWeek does not materialize a rolling chore across the horizon", async () => {
  // `start:` matters here: without it the interval cadence produces no calendar
  // days and the exclusion would be untestable — the test would pass whether or
  // not the guard existed. With it, the old calendar path WOULD create copies.
  const calls = stubLinear({
    templates: [
      TPL("Mop", `every: 14d
start: ${ymd(-28)}`),
      TPL("Trash", "estimate: 30m", ["weekly", "monday"]),
    ],
  });
  const { runWeek } = await import("../src/recurring.js");
  await runWeek(ENV());
  const titles = calls.created.map((c) => c.input.title);
  assert.ok(!titles.includes("Mop"), `rolling chore was materialized by runWeek: ${titles.join(", ")}`);
});

test("runWeek does not SWEEP an overdue rolling instance", async () => {
  // `every: 7d` is the case that matters: defaultOnMiss resolves a 7-day
  // interval to "replace", so without the guard the sweep WOULD archive this —
  // and that is the worst outcome available. Archiving destroys the completion
  // record the next cycle counts from AND leaves the title with no live
  // instance, so the chore would come back scheduled from a completion that
  // never happened. Clean bathrooms, Sweep/vacuum downstairs and Brush Nero are
  // all in this band.
  const calls = stubLinear({
    templates: [TPL("Clean bathrooms", "every: 7d")],
    issues: [
      { id: "live-1", title: "Clean bathrooms", dueDate: ymd(-30), completedAt: null, assignee: { id: "u1" }, state: { type: "unstarted" } },
    ],
  });
  const { runWeek } = await import("../src/recurring.js");
  const r = await runWeek(ENV());
  assert.equal(r.archived, 0, "overdue is how a rolling chore is supposed to look — it is not a reason to archive");
  assert.ok(!calls.queries.some((q) => /Archive/i.test(q)), "no archive mutation should be sent");
});

test("runWeek does not RECONCILE a future rolling instance as stale", async () => {
  // Reconcile only looks at future, in-horizon copies, and it archives any
  // whose due date the current templates do not produce. Nothing plans a
  // rolling chore, so every single one of them looks stale by that test — this
  // is the pass that would have quietly cleared the board overnight.
  const calls = stubLinear({
    templates: [TPL("Mop", "every: 14d")],
    issues: [
      { id: "live-1", title: "Mop", dueDate: ymd(3), completedAt: null, assignee: { id: "u1" }, state: { type: "unstarted" } },
    ],
  });
  const { runWeek } = await import("../src/recurring.js");
  const r = await runWeek(ENV());
  assert.equal(r.moved, 0, "a rolling instance is not a stale copy left by a schedule change");
  assert.ok(!calls.queries.some((q) => /Archive/i.test(q)), "no archive mutation should be sent");
});
