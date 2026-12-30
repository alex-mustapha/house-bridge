import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  addWatch, listWatch, setWatchStatus, skipWatch, getWatch, watchCounts, removeWatch,
} from "../src/watchlist.js";

// A REAL SQLite engine standing in for D1, rather than a hand-rolled fake. The
// interesting behaviour here IS the SQL -- the dedup lookup, the ordering, the
// partial UPDATE in skipWatch -- so a fake that pattern-matches the query
// strings would be testing the test. node:sqlite speaks the same dialect D1
// does, so a mistake in the SQL fails here instead of in production.
function d1() {
  const db = new DatabaseSync(":memory:");
  return {
    _db: db,
    prepare(sql) {
      let args = [];
      const api = {
        bind: (...a) => ((args = a), api),
        run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
        first: async () => db.prepare(sql).get(...args) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
      };
      return api;
    },
  };
}

// The module memoizes "schema is ready" per process, so each test needs its own
// env AND a reset of that flag. Importing fresh is the honest way to do it.
async function freshEnv() {
  const mod = await import("../src/watchlist.js?t=" + Math.random());
  const env = { DB: d1() };
  await mod.ensureWatchSchema(env);
  return { env, mod };
}

const T0 = new Date("2026-12-01T12:00:00Z");
const days = (n) => new Date(T0.getTime() + n * 86400000);

test("the queue comes back oldest first", async () => {
  const { env, mod } = await freshEnv();
  await mod.addWatch(env, { title: "Third", now: days(2) });
  await mod.addWatch(env, { title: "First", now: days(0) });
  await mod.addWatch(env, { title: "Second", now: days(1) });
  const q = await mod.listWatch(env);
  assert.deepEqual(q.map((r) => r.title), ["First", "Second", "Third"]);
});

test("the same link twice is one queue entry", async () => {
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "Sinners", url: "https://letterboxd.com/film/sinners/", now: days(0) });
  assert.equal(a.added, true);
  // Same film, pasted from a phone a week later with share junk attached.
  const b = await mod.addWatch(env, {
    title: "sinners", url: "https://www.letterboxd.com/film/sinners?utm_source=ios", now: days(7),
  });
  assert.equal(b.added, false, "the second paste must not create a twin");
  assert.equal(b.duplicate.title, "Sinners");
  assert.equal((await mod.listWatch(env)).length, 1);
});

test("the same title twice is one entry, even with no link", async () => {
  const { env, mod } = await freshEnv();
  await mod.addWatch(env, { title: "The Studio", now: days(0) });
  const b = await mod.addWatch(env, { title: "the studio", now: days(1) });
  assert.equal(b.added, false, "case alone is not a different show");
});

test("re-adding something already watched reports it instead of requeueing", async () => {
  // Silently queueing a film you finished last month is the failure mode here:
  // you would sit down to it twice and only notice halfway through.
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "Dune", url: "https://ex.com/dune", now: days(0) });
  await mod.setWatchStatus(env, a.row.id, "watched", "Alex", days(3));
  const b = await mod.addWatch(env, { title: "Dune", url: "https://ex.com/dune", now: days(9) });
  assert.equal(b.added, false);
  assert.equal(b.duplicate.status, "watched");
  assert.equal((await mod.listWatch(env, { status: "queued" })).length, 0);
});

test("marking something watched takes it out of the queue", async () => {
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "A", now: days(0) });
  await mod.addWatch(env, { title: "B", now: days(1) });
  await mod.setWatchStatus(env, a.row.id, "watched", "Kristal", days(2));
  assert.deepEqual((await mod.listWatch(env)).map((r) => r.title), ["B"]);
  const done = await mod.getWatch(env, a.row.id);
  assert.equal(done.resolved_by, "Kristal");
  assert.equal(done.resolved_at, days(2).toISOString());
});

test("putting something back in the queue clears who finished it", async () => {
  // Otherwise a mis-click leaves a "watched by Alex" stamp on a queued item.
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "A", now: days(0) });
  await mod.setWatchStatus(env, a.row.id, "watched", "Alex", days(1));
  await mod.setWatchStatus(env, a.row.id, "queued", "Alex", days(2));
  const back = await mod.getWatch(env, a.row.id);
  assert.equal(back.resolved_by, null);
  assert.equal(back.resolved_at, null);
  assert.equal((await mod.listWatch(env)).length, 1);
});

test("skip sends an item to the back without rewriting when it was added", async () => {
  // This is the release valve on a strict FIFO: you can pass on tonight's top
  // pick, but the list must keep saying how long it has really been waiting,
  // or skipping would quietly launder an item into looking new.
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "Documentary", now: days(0) });
  await mod.addWatch(env, { title: "Comedy", now: days(1) });
  assert.deepEqual((await mod.listWatch(env)).map((r) => r.title), ["Documentary", "Comedy"]);

  await mod.skipWatch(env, a.row.id, days(5));
  assert.deepEqual(
    (await mod.listWatch(env)).map((r) => r.title),
    ["Comedy", "Documentary"],
    "the skipped item goes behind the one that was second",
  );
  const moved = await mod.getWatch(env, a.row.id);
  assert.equal(moved.added_at, days(0).toISOString(), "added_at must not move");
  assert.equal(moved.queued_at, days(5).toISOString(), "only the queue position moves");
});

test("skip does nothing to an item that is no longer queued", async () => {
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "A", now: days(0) });
  await mod.setWatchStatus(env, a.row.id, "watched", "Alex", days(1));
  await mod.skipWatch(env, a.row.id, days(9));
  const r = await mod.getWatch(env, a.row.id);
  assert.equal(r.status, "watched", "a watched item must not be resurrected by a skip");
  assert.equal(r.queued_at, days(0).toISOString());
});

test("counts are reported per status", async () => {
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "A", now: days(0) });
  const b = await mod.addWatch(env, { title: "B", now: days(1) });
  await mod.addWatch(env, { title: "C", now: days(2) });
  await mod.setWatchStatus(env, a.row.id, "watched", "Alex", days(3));
  await mod.setWatchStatus(env, b.row.id, "dropped", "Alex", days(3));
  assert.deepEqual(await mod.watchCounts(env), { queued: 1, watched: 1, dropped: 1 });
});

test("an unknown status is refused rather than written", async () => {
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "A", now: days(0) });
  // "watching" was removed deliberately; it must not quietly come back as data.
  for (const bad of ["finished", "watching", "in-progress"]) {
    await assert.rejects(() => mod.setWatchStatus(env, a.row.id, bad, "Alex"), /bad status/, bad);
  }
  assert.equal((await mod.getWatch(env, a.row.id)).status, "queued");
});

test("an add with nothing usable is rejected, not stored as a blank row", async () => {
  const { env, mod } = await freshEnv();
  const r = await mod.addWatch(env, { title: "   ", now: days(0) });
  assert.equal(r.added, false);
  assert.equal((await mod.listWatch(env, { status: "all" })).length, 0);
});

test("removing an item takes it out entirely", async () => {
  const { env, mod } = await freshEnv();
  const a = await mod.addWatch(env, { title: "A", now: days(0) });
  await mod.removeWatch(env, a.row.id);
  assert.equal(await mod.getWatch(env, a.row.id), null);
});
