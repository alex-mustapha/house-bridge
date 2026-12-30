import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeUrl, firstUrl, cleanTitle, titleFromUrl, hostLabel,
  waitedLabel, renderWatchlist,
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
  assert.match(out, /Oldest first/);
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
