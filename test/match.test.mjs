// Title matching. Added when "Put away laundry" was created alongside "Laundry":
// findActiveByTitle matches on substring, so "laundry" hits both, and both are
// due the same Saturday — a bare due-date sort chose arbitrarily, so
// `/chores done chore:Laundry` could resolve the wrong chore.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickBestMatch } from "../src/linear.js";

const both = [
  { title: "Put away laundry", dueDate: "2026-11-21", id: "A" },
  { title: "Laundry", dueDate: "2026-11-21", id: "B" },
];

test("an exact title wins over a substring match", () => {
  assert.equal(pickBestMatch(both, "Laundry").id, "B");
  assert.equal(pickBestMatch(both, "Put away laundry").id, "A");
});

test("exact wins even when the other match is due sooner", () => {
  const earlier = [
    { title: "Put away laundry", dueDate: "2026-11-01", id: "A" },
    { title: "Laundry", dueDate: "2026-12-01", id: "B" },
  ];
  assert.equal(pickBestMatch(earlier, "Laundry").id, "B", "the due date must not override an exact hit");
});

test("matching is case- and whitespace-insensitive", () => {
  assert.equal(pickBestMatch(both, "  LAUNDRY  ").id, "B");
});

test("with no exact hit it falls back to soonest due", () => {
  const partial = [
    { title: "Laundry", dueDate: "2026-12-01", id: "B" },
    { title: "Put away laundry", dueDate: "2026-11-01", id: "A" },
  ];
  assert.equal(pickBestMatch(partial, "laundr").id, "A");
});

test("undated matches sort last", () => {
  const mixed = [
    { title: "Alpha thing", dueDate: null, id: "A" },
    { title: "Beta thing", dueDate: "2026-11-21", id: "B" },
  ];
  assert.equal(pickBestMatch(mixed, "thing").id, "B");
});

test("empty or missing input is null, not a throw", () => {
  assert.equal(pickBestMatch([], "x"), null);
  assert.equal(pickBestMatch(undefined, "x"), null);
});

test("missing search text still returns a match rather than throwing", () => {
  // No text means no exact hit, so it falls through to the due-date sort. With
  // equal due dates that is array order, which is arbitrary but defined — the
  // contract is only that it returns something.
  assert.ok(pickBestMatch(both, undefined));
  assert.ok(pickBestMatch(both, ""));
  // When the dates differ the fallback is meaningful.
  const spread = [
    { title: "Laundry", dueDate: "2026-12-01", id: "B" },
    { title: "Put away laundry", dueDate: "2026-11-01", id: "A" },
  ];
  assert.equal(pickBestMatch(spread, "").id, "A", "soonest due wins the fallback");
});

test("it does not mutate the caller's array", () => {
  const arr = [...both];
  const before = arr.map((m) => m.id).join();
  pickBestMatch(arr, "laundr");
  assert.equal(arr.map((m) => m.id).join(), before, "sorting in place would surprise callers");
});
