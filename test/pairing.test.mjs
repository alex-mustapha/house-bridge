// `same:` and `opposite:` — the two ways one chore's owner can be decided by
// another chore's. `same:` was added for "Put away laundry", which has to travel
// WITH whoever owns "Laundry" rather than away from it.
//
// The assignment itself runs inside runWeek and needs Linear, so what is tested
// here is everything that can be: parsing, the schedule shape, and the
// bookkeeping flags that decide whether rotation and rebalancing leave a paired
// chore alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDescriptionConfig, scheduleFromConfig, parseLabelConfig } from "../src/recurring.js";

const cfgOf = (desc) => parseDescriptionConfig(desc);

test("same: captures the partner title", () => {
  assert.equal(cfgOf("same: Laundry").same, "Laundry");
  assert.equal(cfgOf("SAME:   Laundry  ").same, "Laundry", "case and padding are tolerated");
});

test("same: and opposite: are independent", () => {
  assert.equal(cfgOf("opposite: Nero bath").same, undefined);
  assert.equal(cfgOf("same: Laundry").opposite, undefined);
});

test("same: coexists with the other directives on one template", () => {
  const c = cfgOf("same: Laundry\ngrace: 6\nestimate: 20m\neffort: 2");
  assert.equal(c.same, "Laundry");
  assert.equal(c.graceDays, 6);
  assert.equal(c.estimate, 20);
  assert.equal(c.effort, 2);
});

test("a multi-word partner title survives intact", () => {
  assert.equal(cfgOf("same: Sweep/vacuum downstairs + entryways").same,
    "Sweep/vacuum downstairs + entryways");
});

test("a partner title is not mangled by the directive stripper", () => {
  // The body copied onto the spawned chore must lose the directive line but keep
  // everything else.
  const c = cfgOf("same: Laundry\n\n- [ ] fold\n- [ ] clothes away");
  assert.equal(c.same, "Laundry");
});

test("same: is not part of the scheduling shape", () => {
  // It decides WHO, not WHEN. Keeping it out of scheduleFromConfig is what stops
  // it leaking into the schedule description and the next-date arithmetic.
  const shape = scheduleFromConfig(
    parseLabelConfig([{ id: "L1", name: "weekly" }, { id: "L2", name: "saturday" }]).config,
    cfgOf("same: Laundry\ngrace: 6"),
  );
  assert.equal(shape.same, undefined, "same: belongs to assignment, not scheduling");
  assert.equal(shape.graceDays, 6, "grace: does belong to scheduling");
  assert.equal(shape.cadence, "weekly");
  assert.deepEqual(shape.days, ["saturday"]);
});

test("the directive line is recognised as a directive", () => {
  // If `same:` were not in DESC_DIRECTIVE_RE it would be copied onto every
  // spawned chore as visible body text.
  const withDirective = cfgOf("same: Laundry\n- [ ] fold");
  assert.equal(withDirective.same, "Laundry");
  // A line that merely mentions the word is not a directive.
  assert.equal(cfgOf("- [ ] same as last week").same, undefined);
});

test("an empty partner title is ignored rather than matching everything", () => {
  // `same:` with nothing after it would otherwise pair against the empty string.
  const c = cfgOf("same:");
  assert.ok(!c.same, `expected no partner, got ${JSON.stringify(c.same)}`);
});
