import { test } from "node:test";
import assert from "node:assert/strict";
import { watchButtons, watchPicker, watchCard, NO_EMBEDS } from "../src/interactions.js";

const item = (over = {}) => ({
  id: "abc-123",
  title: "Brotherhood of the Wolf (2002)",
  url: "https://www.imdb.com/title/tt0237534/",
  added_by: "Alex",
  added_at: new Date(Date.now() - 5 * 86400000).toISOString(),
  status: "queued",
  ...over,
});

// --- link previews ----------------------------------------------------------
// Discord unfurls MASKED links too, not just bare ones, so a queue of fifteen
// films rendered fifteen poster cards and filled the screen -- the list became
// unreadable at exactly the length where having a list matters.

test("a single item's card suppresses link previews", () => {
  assert.equal(watchCard(item()).flags & NO_EMBEDS, NO_EMBEDS);
});

test("the card also angle-brackets the URL", () => {
  // Belt and braces: the flag covers this message, the brackets keep the text
  // safe if it is ever reused somewhere the flag is not set.
  assert.match(watchCard(item()).content, /<https:\/\/www\.imdb\.com\/title\/tt0237534\/>/);
});

test("a card with no link does not render empty brackets", () => {
  const c = watchCard(item({ url: null })).content;
  assert.ok(!c.includes("<>"), c);
});

// --- which item do the buttons act on? ---------------------------------------
// The buttons used to hang off the bottom of the whole queue, where "Not
// tonight" and "Drop" read as acting on nothing in particular -- no item had
// been selected, so the only way to know they meant the top row was to have
// written the code.

test("every button names the item it acts on", () => {
  const rows = watchButtons(item());
  const labels = rows.flatMap((r) => r.components.map((c) => c.label));
  assert.equal(labels.length, 4);
  for (const l of labels) {
    assert.match(l, /Brotherhood of the Wolf/, l);
  }
});

test("every button carries that item's id", () => {
  const ids = watchButtons(item()).flatMap((r) => r.components.map((c) => c.custom_id));
  assert.deepEqual(ids, [
    "w:watching:abc-123",
    "w:watched:abc-123",
    "w:skip:abc-123",
    "w:dropped:abc-123",
  ]);
});

test("a long title is trimmed but the verb always survives", () => {
  // Discord rejects a label over 80 chars outright, so the whole row would fail
  // to render rather than degrade.
  const long = watchButtons(item({ title: "A".repeat(200) }));
  for (const row of long) {
    for (const b of row.components) {
      assert.ok(b.label.length <= 80, `${b.label.length} chars`);
      assert.match(b.label, /^(Watching|Watched|Not tonight|Drop) \u00b7 /, b.label);
    }
  }
});

test("buttons are split across rows within Discord's 5-per-row cap", () => {
  const rows = watchButtons(item());
  assert.ok(rows.length <= 5);
  for (const r of rows) assert.ok(r.components.length <= 5);
});

test("no item means no buttons", () => {
  assert.deepEqual(watchButtons(null), []);
});

// --- the queue gets a picker, not buttons ------------------------------------

test("the queue offers a picker so no action is ambiguous", () => {
  const rows = [item(), item({ id: "b", title: "Digger (2026)" })];
  const [row] = watchPicker(rows);
  const menu = row.components[0];
  assert.equal(menu.type, 3, "a string select, not buttons");
  assert.match(menu.placeholder, /pick/i);
  assert.deepEqual(menu.options.map((o) => o.value), ["abc-123", "b"]);
  assert.match(menu.options[0].label, /^1\. /, "numbered to match the list on screen");
});

test("the picker stays inside Discord's 25-option cap", () => {
  const many = Array.from({ length: 40 }, (_, i) => item({ id: "i" + i, title: "Film " + i }));
  const menu = watchPicker(many)[0].components[0];
  assert.equal(menu.options.length, 25);
  for (const o of menu.options) {
    assert.ok(o.label.length <= 100, o.label);
    if (o.description) assert.ok(o.description.length <= 100);
  }
});

test("an empty queue offers no picker", () => {
  assert.deepEqual(watchPicker([]), []);
});

// --- the random pick ---------------------------------------------------------
// A strict FIFO always has a top, but the top is sometimes a documentary on a
// Friday night. This is the escape hatch -- and unlike `skip` it changes
// nothing, so passing on the suggestion costs nothing.

test("a random pick offers a reroll; the ordinary top item does not", () => {
  const plain = watchCard(item());
  const rolled = watchCard(item(), { random: true });
  const ids = (c) => c.components.flatMap((r) => r.components.map((x) => x.custom_id));
  assert.ok(!ids(plain).includes("w:reroll:_"), "no reroll on /watch next");
  assert.ok(
    ids(rolled).includes("w:reroll:_"),
    "a random pick you do not fancy must be rerollable on the spot, or the dice button is useless",
  );
});

test("a rerollable card still fits Discord's 5-row cap", () => {
  const rolled = watchCard(item(), { random: true });
  assert.ok(rolled.components.length <= 5, rolled.components.length);
});

test("the reroll does not lose the act buttons for the shown item", () => {
  const rolled = watchCard(item(), { random: true });
  const ids = rolled.components.flatMap((r) => r.components.map((x) => x.custom_id));
  for (const want of ["w:watching:abc-123", "w:watched:abc-123", "w:skip:abc-123", "w:dropped:abc-123"]) {
    assert.ok(ids.includes(want), want);
  }
});
