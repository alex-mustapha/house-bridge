import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeUrl, firstUrl, cleanTitle, titleFromUrl, hostLabel,
  waitedLabel, renderWatchlist, fallbackTitle, isUnresolvedTitle, titleFromTmdb,
} from "../src/watchlist.js";

// --- link identity ----------------------------------------------------------
// Dedup hangs entirely on normalizeUrl: if the same link pasted from a phone
// and a laptop doesn't collapse to one string, the queue fills with twins.

test("the same link from two devices normalizes to one identity", () => {
  const phone = "https://www.youtube.com/watch?v=abc123&si=xYz&feature=share";
  const desktop = "https://youtube.com/watch?v=abc123";
  assert.equal(normalizeUrl(phone), normalizeUrl(desktop));
});

test("the query is kept where it IS the identity", () => {
  // Dropping the query wholesale would make every YouTube link identical.
  assert.notEqual(
    normalizeUrl("https://youtube.com/watch?v=aaa"),
    normalizeUrl("https://youtube.com/watch?v=bbb"),
  );
  assert.match(normalizeUrl("https://youtube.com/watch?v=aaa"), /v=aaa/);
});

test("tracking junk is stripped but real params survive", () => {
  assert.equal(
    normalizeUrl("https://ex.com/a?utm_source=x&gclid=y&page=2&fbclid=z"),
    "ex.com/a?page=2",
  );
});

test("a trailing slash and a fragment are not a different film", () => {
  assert.equal(
    normalizeUrl("https://letterboxd.com/film/sinners/#reviews"),
    normalizeUrl("https://letterboxd.com/film/sinners"),
  );
});

test("non-http links are refused rather than queued", () => {
  // javascript: and data: URLs would be rendered as hrefs on the page.
  for (const bad of ["javascript:alert(1)", "data:text/html,<b>x", "ftp://x/y", "not a url"]) {
    assert.equal(normalizeUrl(bad), null, bad);
  }
});

// --- pulling the link out of a pasted message -------------------------------

test("a link is found among surrounding chatter", () => {
  assert.equal(
    firstUrl("ok this looks great https://ex.com/film/x we should watch it"),
    "https://ex.com/film/x",
  );
});

test("sentence punctuation is not part of the link", () => {
  assert.equal(firstUrl("watch https://ex.com/a."), "https://ex.com/a");
  assert.equal(firstUrl("(https://ex.com/b)"), "https://ex.com/b");
});

test("a message with no link yields nothing", () => {
  assert.equal(firstUrl("we should watch sinners"), null);
});

// --- titles -----------------------------------------------------------------

test("site furniture is trimmed off a fetched title", () => {
  assert.equal(cleanTitle("Sinners (2025) - IMDb"), "Sinners (2025)");
  assert.equal(cleanTitle("Some Trailer - YouTube"), "Some Trailer");
});

test("a page title is read from og:title ahead of <title>", async () => {
  const fake = async () => ({
    ok: true,
    text: async () =>
      '<html><head><title>Fallback - IMDb</title>' +
      '<meta property="og:title" content="Sinners &amp; Saints"></head></html>',
  });
  assert.equal(await titleFromUrl("https://x.test/a", fake), "Sinners & Saints");
});

test("a dead or blocked link still gets added, under its host", async () => {
  // The add must not fail because a site was slow or refused the fetch --
  // losing the link is worse than an ugly title.
  const dead = async () => {
    throw new Error("network");
  };
  assert.equal(await titleFromUrl("https://x.test/a", dead), null);
  assert.equal(hostLabel("https://www.letterboxd.com/film/x/"), "letterboxd.com");
});

test("a non-200 page does not become the title", async () => {
  const notFound = async () => ({ ok: false, text: async () => "<title>404 Not Found</title>" });
  assert.equal(await titleFromUrl("https://x.test/a", notFound), null);
});

// --- how long it has waited --------------------------------------------------

test("waiting time reads in the unit that makes sense", () => {
  const now = new Date("2026-12-30T12:00:00Z");
  const ago = (d) => new Date(now - d * 86400000).toISOString();
  assert.equal(waitedLabel(ago(0), now), "today");
  assert.equal(waitedLabel(ago(1), now), "yesterday");
  assert.equal(waitedLabel(ago(5), now), "5d ago");
  assert.equal(waitedLabel(ago(21), now), "3w ago");
  assert.equal(waitedLabel(ago(95), now), "3mo ago");
});

// --- rendering ----------------------------------------------------------------

const rows = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: "id" + i,
    title: "Film " + i,
    url: "https://ex.com/" + i,
    added_by: i % 2 ? "Kristal" : "Alex",
    added_at: new Date(Date.now() - (n - i) * 86400000).toISOString(),
    status: "queued",
  }));

test("the queue renders oldest first, numbered from the top", () => {
  const out = renderWatchlist(rows(3), { counts: { queued: 3 } });
  const order = [...out.matchAll(/Film (\d)/g)].map((m) => m[1]);
  assert.deepEqual(order, ["0", "1", "2"], "position 1 is the longest-waiting");
  assert.match(out, /3 queued/);
});

test("a long queue is truncated with a count of the rest", () => {
  // Discord caps a message around 2000 characters; an unbounded list would
  // silently fail to post once the watchlist got real use.
  const out = renderWatchlist(rows(40), { counts: { queued: 40 }, limit: 15 });
  assert.match(out, /\+25 more/);
  assert.ok(out.length < 2000, "stays inside Discord's message limit, was " + out.length);
});

test("an empty queue says how to fill it", () => {
  const out = renderWatchlist([], {});
  assert.match(out, /empty/i);
  assert.match(out, /watch add/);
});

// --- IMDb ------------------------------------------------------------------
// IMDb is what actually gets pasted into #watchlist, and it serves bots a 202
// with an EMPTY body -- not a 403 -- so `res.ok` is true and a plain scrape
// looks like a page with no title. Left to the hostname fallback the queue read
// "imdb.com, imdb.com, imdb.com".

import { imdbIdFromUrl, titleFromImdb } from "../src/watchlist.js";

test("an IMDb title id is pulled out of any of its URL shapes", () => {
  assert.equal(imdbIdFromUrl("https://www.imdb.com/title/tt0237534/?_ssoLoop=1"), "tt0237534");
  assert.equal(imdbIdFromUrl("https://m.imdb.com/title/tt31450459"), "tt31450459");
  assert.equal(imdbIdFromUrl("https://imdb.com/title/tt14173636/?ref_=fn_t_1"), "tt14173636");
  assert.equal(imdbIdFromUrl("https://letterboxd.com/film/sinners/"), null);
});

test("an IMDb id resolves to a title and year", async () => {
  const fake = async () => ({
    ok: true,
    json: async () => ({
      results: { bindings: [{ label: { value: "Digger" }, year: { value: "2026" } }] },
    }),
  });
  assert.equal(await titleFromImdb("tt31450459", fake), "Digger (2026)");
});

test("a title with no release year still resolves", async () => {
  const fake = async () => ({
    ok: true,
    json: async () => ({ results: { bindings: [{ label: { value: "Untitled Thing" } }] } }),
  });
  assert.equal(await titleFromImdb("tt1", fake), "Untitled Thing");
});

test("anything that is not a real IMDb id is refused without a request", async () => {
  // Also what keeps the SPARQL query injection-free -- the id is interpolated.
  let called = false;
  const spy = async () => ((called = true), { ok: true, json: async () => ({}) });
  for (const bad of ['tt1" . } INJECT {', "nope", "", null]) {
    assert.equal(await titleFromImdb(bad, spy), null, String(bad));
  }
  assert.equal(called, false, "no request should go out for a malformed id");
});

test("an IMDb link Wikidata does not know still falls back to a scrape", async () => {
  // A brand-new title may not be in Wikidata yet; the scrape is still worth a go
  // before giving up on the hostname.
  const calls = [];
  const fake = async (u) => {
    calls.push(u);
    if (u.includes("wikidata")) return { ok: true, json: async () => ({ results: { bindings: [] } }) };
    return { ok: true, text: async () => "<title>Some Film - IMDb</title>" };
  };
  assert.equal(await titleFromUrl("https://www.imdb.com/title/tt9/", fake), "Some Film");
  assert.equal(calls.length, 2, "tries Wikidata first, then the page");
});

test("IMDb's empty 202 is not mistaken for a title", async () => {
  // The exact live failure: 200-family status, zero-length body.
  const fake = async (u) =>
    u.includes("wikidata")
      ? { ok: true, json: async () => ({ results: { bindings: [] } }) }
      : { ok: true, text: async () => "" };
  assert.equal(await titleFromUrl("https://www.imdb.com/title/tt9/", fake), null);
});

// --- unresolved titles -------------------------------------------------------
// "imdb.com" is a useless thing to call a film, and it is a real outcome:
// Wikidata's P345 coverage has holes (nothing for tt1255953 or tt18382850) and
// IMDb serves bots a 202 with an empty body, so resolution failing is normal.

test("an unresolved IMDb link keeps its id, not the hostname", () => {
  assert.equal(fallbackTitle("https://www.imdb.com/title/tt18382850/"), "tt18382850");
  assert.equal(fallbackTitle("https://www.imdb.com/title/tt1255953/?ref_=chttp_t_8"), "tt1255953");
});

test("a non-IMDb link still falls back to the host", () => {
  assert.equal(fallbackTitle("https://www.netflix.com/title/81234"), "netflix.com");
});

test("a placeholder title is recognised so it can be retried", () => {
  const u = "https://www.imdb.com/title/tt18382850/";
  assert.equal(isUnresolvedTitle("tt18382850", u), true);
  assert.equal(isUnresolvedTitle("imdb.com", u), true);
  assert.equal(isUnresolvedTitle("", u), true);
  assert.equal(isUnresolvedTitle("   ", u), true);
});

test("a real title is never mistaken for a placeholder", () => {
  const u = "https://www.imdb.com/title/tt18382850/";
  assert.equal(isUnresolvedTitle("Incendies (2010)", u), false);
  assert.equal(isUnresolvedTitle("The Chair Company", u), false);
  // A film actually called something tt-ish is vanishingly unlikely, but a
  // title merely containing an id-like word must not count.
  assert.equal(isUnresolvedTitle("tt Goes to Town", u), false);
});

// --- TMDB --------------------------------------------------------------------
// The reason for adding it: it maps an IMDb id exactly, so there is no title
// guesswork, and unlike Wikidata it actually knows every id.

const tmdbRes = (body) => async () => ({ ok: true, status: 200, json: async () => body });

test("a film comes back with its release year", async () => {
  const got = await titleFromTmdb(
    "tt1255953",
    "abc123",
    tmdbRes({ movie_results: [{ title: "Incendies", release_date: "2010-09-04" }] }),
  );
  assert.equal(got, "Incendies (2010)");
});

test("a series uses name and first air date, not title", async () => {
  const got = await titleFromTmdb(
    "tt10160804",
    "abc123",
    tmdbRes({ movie_results: [], tv_results: [{ name: "Hawkeye", first_air_date: "2021-11-24" }] }),
  );
  assert.equal(got, "Hawkeye (2021)");
});

test("a title with no date still resolves", async () => {
  const got = await titleFromTmdb(
    "tt1",
    "abc123",
    tmdbRes({ movie_results: [{ title: "Untitled Thing" }] }),
  );
  assert.equal(got, "Untitled Thing");
});

test("empty results yield null rather than a bad title", async () => {
  const got = await titleFromTmdb(
    "tt1",
    "abc123",
    tmdbRes({ movie_results: [], tv_results: [], tv_episode_results: [] }),
  );
  assert.equal(got, null);
});

test("no key means no request at all", async () => {
  let called = false;
  const got = await titleFromTmdb("tt1255953", "", async () => {
    called = true;
    return { ok: true, json: async () => ({}) };
  });
  assert.equal(got, null);
  assert.equal(called, false, "must not call TMDB without a key");
});

test("a v4 token goes in the header and never in the URL", async () => {
  // Sending a JWT as ?api_key= just fails, and a key in a query string is the
  // thing most likely to end up in someone's logs.
  let seen = null;
  await titleFromTmdb("tt1255953", "eyJhbGciOiJIUzI1NiJ9.payload.sig", async (url, init) => {
    seen = { url: String(url), init };
    return { ok: true, status: 200, json: async () => ({ movie_results: [{ title: "X" }] }) };
  });
  assert.ok(!seen.url.includes("api_key"), seen.url);
  assert.ok(!seen.url.includes("eyJ"), "token leaked into the URL");
  assert.match(seen.init.headers.Authorization, /^Bearer eyJ/);
});

test("a v3 key goes in the query, where TMDB wants it", async () => {
  let seen = null;
  await titleFromTmdb("tt1255953", "0123456789abcdef", async (url, init) => {
    seen = { url: String(url), init };
    return { ok: true, status: 200, json: async () => ({ movie_results: [{ title: "X" }] }) };
  });
  assert.match(seen.url, /api_key=0123456789abcdef/);
  assert.equal(seen.init.headers.Authorization, undefined);
});

test("a malformed id is refused before any request", async () => {
  let called = false;
  const got = await titleFromTmdb("'; DROP TABLE--", "abc", async () => {
    called = true;
    return { ok: true, json: async () => ({}) };
  });
  assert.equal(got, null);
  assert.equal(called, false);
});

test("TMDB is tried before Wikidata and wins", async () => {
  // Order is the point: Wikidata is the one with the holes.
  const hosts = [];
  const got = await titleFromUrl(
    "https://www.imdb.com/title/tt1255953/",
    async (url) => {
      hosts.push(new URL(String(url)).host);
      return {
        ok: true,
        status: 200,
        json: async () => ({ movie_results: [{ title: "Incendies", release_date: "2010-01-01" }] }),
        text: async () => "",
      };
    },
    { tmdbKey: "abc123" },
  );
  assert.equal(got, "Incendies (2010)");
  assert.deepEqual(hosts, ["api.themoviedb.org"], "should not have needed Wikidata");
});

test("without a key the chain is unchanged", async () => {
  const hosts = [];
  await titleFromUrl("https://www.imdb.com/title/tt1255953/", async (url) => {
    hosts.push(new URL(String(url)).host);
    return {
      ok: true,
      status: 200,
      json: async () => ({ results: { bindings: [] } }),
      text: async () => "",
    };
  });
  assert.ok(!hosts.includes("api.themoviedb.org"), "called TMDB with no key");
  assert.equal(hosts[0], "query.wikidata.org");
});
