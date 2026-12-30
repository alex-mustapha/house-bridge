import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell, splitTitleYear, letterboxdCsv } from "../src/watchlist.js";

// Letterboxd's import format, per their docs at /about/importing-data/.
// The one that bites: their escaping is NOT RFC 4180. The docs say to escape a
// quote inside a quoted string "by prefixing them with a backslash" -- doubling
// it, which is what every CSV library does, produces a file that imports wrong.

test("a quote inside a field is backslash-escaped, not doubled", () => {
  assert.equal(csvCell('The "Burbs'), '"The \\"Burbs"');
  assert.notEqual(csvCell('The "Burbs'), '"The ""Burbs"""', "RFC 4180 doubling is wrong here");
});

test("a title containing a comma is quoted", () => {
  // Straight from their own example.
  assert.equal(csvCell("Paris, Texas"), '"Paris, Texas"');
});

test("an ordinary title is left unquoted", () => {
  assert.equal(csvCell("Top Gun"), "Top Gun");
});

test("newlines force quoting", () => {
  assert.equal(csvCell("a\nb"), '"a\nb"');
});

test("null and undefined become empty, not the words", () => {
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
});

// --- year handling -----------------------------------------------------------
// Titles are stored as "Digger (2026)" because that reads well in Discord;
// Letterboxd matches better with the year in its own column.

test("a trailing year is split into its own column", () => {
  assert.deepEqual(splitTitleYear("Digger (2026)"), { title: "Digger", year: "2026" });
  assert.deepEqual(splitTitleYear("Brotherhood of the Wolf (2002)"), {
    title: "Brotherhood of the Wolf",
    year: "2002",
  });
});

test("parentheses that are not a year are left in the title", () => {
  // Otherwise `Alien (Director's Cut)` would lose half its name.
  assert.deepEqual(splitTitleYear("Alien (Director's Cut)"), {
    title: "Alien (Director's Cut)",
    year: null,
  });
  assert.deepEqual(splitTitleYear("Se7en"), { title: "Se7en", year: null });
});

// --- the files ----------------------------------------------------------------

const row = (over = {}) => ({
  title: "Digger (2026)",
  url: "https://www.imdb.com/title/tt31450459/",
  added_at: "2026-12-30T12:00:00Z",
  resolved_at: null,
  ...over,
});

test("the watchlist file carries the IMDb id, so nothing is matched by guesswork", () => {
  const csv = letterboxdCsv([row()]);
  assert.equal(csv, "imdbID,Title,Year\ntt31450459,Digger,2026\n");
});

test("the diary file adds the date it was watched", () => {
  const csv = letterboxdCsv([row({ resolved_at: "2026-12-28T23:10:00Z" })], { kind: "diary" });
  assert.equal(csv, "imdbID,Title,Year,WatchedDate\ntt31450459,Digger,2026,2026-12-28\n");
});

test("a watched date is a calendar date, never a timestamp", () => {
  // Their docs are explicit: "Letterboxd accepts calendar dates for diary
  // entries, not timestamps."
  const csv = letterboxdCsv([row({ resolved_at: "2026-12-28T23:10:00Z" })], { kind: "diary" });
  assert.ok(!csv.includes("T23:10"), csv);
});

test("an item with no link still exports, matched on title and year", () => {
  const csv = letterboxdCsv([row({ url: null, title: "The Studio (2025)" })]);
  assert.equal(csv, "imdbID,Title,Year\n,The Studio,2025\n");
});

test("a row with neither an id nor a title is left out rather than padding the file", () => {
  // Letterboxd would import it as a silent no-op.
  const csv = letterboxdCsv([row({ url: null, title: "" }), row()]);
  assert.equal(csv.trim().split("\n").length, 2, csv);
});

test("a non-IMDb link exports on title alone", () => {
  const csv = letterboxdCsv([row({ url: "https://letterboxd.com/film/sinners/", title: "Sinners" })]);
  assert.equal(csv, "imdbID,Title,Year\n,Sinners,\n");
});

test("the file ends with a newline", () => {
  // Some importers drop a final row without one.
  assert.ok(letterboxdCsv([row()]).endsWith("\n"));
});

test("an empty list still produces a valid header", () => {
  assert.equal(letterboxdCsv([]), "imdbID,Title,Year\n");
});

test("no space follows the delimiter", () => {
  // Their docs warn a space after the comma "can interfere with the parsing of
  // quoted strings".
  const csv = letterboxdCsv([row({ title: "Paris, Texas (1984)" })]);
  assert.ok(!/,\s/.test(csv.split("\n")[1].replace(/"[^"]*"/g, "Q")), csv);
});
