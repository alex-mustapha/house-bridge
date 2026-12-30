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

// A fetch that answers any page with one og:title, so retryTitles can be driven
// without touching the network.
function fakeTitle(title) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({ results: { bindings: [] } }),
    text: async () => `<meta property="og:title" content="${title}">`,
  });
}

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

// --- retrying titles ---------------------------------------------------------

test("a retry fixes a placeholder title", async () => {
  const { env, mod } = await freshEnv();
  const u = "https://www.imdb.com/title/tt1255953/";
  await mod.addWatch(env, { title: "tt1255953", url: u, now: days(0) });
  const out = await mod.retryTitles(env, { fetchImpl: fakeTitle("Incendies (2010)") });
  assert.equal(out.checked, 1);
  assert.deepEqual(
    out.fixed.map((f) => f.now),
    ["Incendies (2010)"],
  );
  const rows = await mod.listWatch(env, { status: "queued" });
  assert.equal(rows[0].title, "Incendies (2010)");
});

test("a retry leaves a real title alone and costs nothing", async () => {
  const { env, mod } = await freshEnv();
  let calls = 0;
  await mod.addWatch(env, {
    title: "Memories of Murder (2005)",
    url: "https://www.imdb.com/title/tt0353969/",
    now: days(0),
  });
  const out = await mod.retryTitles(env, {
    fetchImpl: async () => {
      calls += 1;
      throw new Error("should not be called");
    },
  });
  assert.equal(out.checked, 0);
  assert.equal(calls, 0, "a resolved row must not cost a subrequest");
});

test("a retry that resolves to nothing better does not overwrite", async () => {
  // The id is more useful than the hostname, so a scrape that only yields
  // "imdb.com" must not win.
  const { env, mod } = await freshEnv();
  const u = "https://www.imdb.com/title/tt1255953/";
  await mod.addWatch(env, { title: "tt1255953", url: u, now: days(0) });
  const out = await mod.retryTitles(env, { fetchImpl: fakeTitle("imdb.com") });
  assert.equal(out.fixed.length, 0);
  assert.equal((await mod.listWatch(env, { status: "queued" }))[0].title, "tt1255953");
});

test("the retry is capped so it cannot blow the subrequest budget", async () => {
  // A Worker invocation gets 50 subrequests; this runs inside the sync, which
  // already spends some, so it must never scale with the size of the backlog.
  const { env, mod } = await freshEnv();
  for (let i = 0; i < 10; i += 1) {
    await mod.addWatch(env, {
      title: `tt000000${i}`,
      url: `https://www.imdb.com/title/tt000000${i}/`,
      now: days(i),
    });
  }
  let calls = 0;
  const out = await mod.retryTitles(env, {
    limit: 3,
    fetchImpl: async (...a) => {
      calls += 1;
      return fakeTitle("Resolved (2020)")(...a);
    },
  });
  assert.equal(out.checked, 3);
  // Two subrequests per row, not one: an IMDb link tries Wikidata first and
  // then falls through to scraping the page. So the real ceiling is 2x the cap,
  // which is what has to stay clear of the 50-subrequest budget.
  assert.ok(calls <= 6, `made ${calls} requests, expected at most 6`);
  assert.ok(calls >= 3, `made only ${calls} requests`);
});

// --- discovery ---------------------------------------------------------------

function fakeDiscover(pages) {
  // pages: { "2022": [ {id,title,release_date,vote_average,vote_count}, ... ] }
  return async (url) => {
    const u = String(url);
    const year = /primary_release_year=(\d+)/.exec(u)?.[1];
    const page = Number(/[?&]page=(\d+)/.exec(u)?.[1] || 1);
    const all = pages[year] || [];
    return {
      ok: true,
      status: 200,
      json: async () => ({ results: page === 1 ? all : [] }),
    };
  };
}

const film = (id, title, year, score, votes = 2000) => ({
  id,
  title,
  release_date: `${year}-06-01`,
  vote_average: score,
  vote_count: votes,
});

test("results are ranked by rating across the whole range", async () => {
  const { env, mod } = await freshEnv();
  env.TMDB_API_KEY = "abc";
  const out = await mod.topRated(env, {
    from: 2022,
    to: 2023,
    fetchImpl: fakeDiscover({
      2022: [film(1, "Lower", 2022, 7.1), film(2, "Highest", 2022, 9.0)],
      2023: [film(3, "Middle", 2023, 8.0)],
    }),
  });
  assert.deepEqual(
    out.rows.map((r) => r.title),
    ["Highest", "Middle", "Lower"],
  );
});

test("a film already on the list is flagged with its status", async () => {
  // This is the whole point of the endpoint: "what did I miss", not "what is
  // good". Matched on normalised title, since discover returns no IMDb id.
  const { env, mod } = await freshEnv();
  env.TMDB_API_KEY = "abc";
  await mod.addWatch(env, { title: "Project Hail Mary (2026)", now: days(0) });
  const out = await mod.topRated(env, {
    from: 2026,
    to: 2026,
    fetchImpl: fakeDiscover({ 2026: [film(9, "Project Hail Mary", 2026, 8.6)] }),
  });
  assert.equal(out.rows[0].have, "queued");
});

test("title matching ignores case, punctuation and the stored year", async () => {
  const { env, mod } = await freshEnv();
  env.TMDB_API_KEY = "abc";
  await mod.addWatch(env, { title: "Spider-Man: Across the Spider-Verse (2023)", now: days(0) });
  const out = await mod.topRated(env, {
    from: 2023,
    to: 2023,
    fetchImpl: fakeDiscover({ 2023: [film(10, "Spider Man Across the SpiderVerse", 2023, 8.3)] }),
  });
  assert.equal(out.rows[0].have, "queued");
});

test("something not on the list is not flagged", async () => {
  const { env, mod } = await freshEnv();
  env.TMDB_API_KEY = "abc";
  await mod.addWatch(env, { title: "Something Else (2024)", now: days(0) });
  const out = await mod.topRated(env, {
    from: 2022,
    to: 2022,
    fetchImpl: fakeDiscover({ 2022: [film(11, "Tar", 2022, 7.5)] }),
  });
  assert.equal(out.rows[0].have, null);
});

test("the vote floor is sent, so the top is not obscure perfect scores", async () => {
  const { env, mod } = await freshEnv();
  env.TMDB_API_KEY = "abc";
  let seen = "";
  await mod.topRated(env, {
    from: 2022,
    to: 2022,
    minVotes: 800,
    fetchImpl: async (url) => {
      seen = String(url);
      return { ok: true, status: 200, json: async () => ({ results: [] }) };
    },
  });
  assert.match(seen, /vote_count\.gte=800/);
  assert.match(seen, /sort_by=vote_average\.desc/);
  // Popularity would answer "what is being talked about this week", which is
  // the opposite of the question being asked.
  assert.ok(!seen.includes("popularity"), seen);
});

test("no key means no requests and a clear error", async () => {
  const { env, mod } = await freshEnv();
  delete env.TMDB_API_KEY;
  let called = false;
  const out = await mod.topRated(env, {
    fetchImpl: async () => {
      called = true;
      return { ok: true, json: async () => ({}) };
    },
  });
  assert.match(out.error, /TMDB_API_KEY/);
  assert.equal(called, false);
});

test("a v4 token never reaches the discover URL either", async () => {
  const { env, mod } = await freshEnv();
  env.TMDB_API_KEY = "eyJhbGciOiJIUzI1NiJ9.payload.sig";
  let seen = null;
  await mod.topRated(env, {
    from: 2022,
    to: 2022,
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init };
      return { ok: true, status: 200, json: async () => ({ results: [] }) };
    },
  });
  assert.ok(!seen.url.includes("eyJ"), "token leaked into the URL");
  assert.match(seen.init.headers.Authorization, /^Bearer eyJ/);
});
