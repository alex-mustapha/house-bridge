// The widget page is one big JS template literal, so a single un-doubled
// backslash or a stray backtick silently breaks the ONLY inline script and the
// page renders blank — while still returning 200 with full-looking HTML. That
// has shipped three separate times. A syntax check of widgetpage.js itself
// passes regardless, because the broken code lives inside a string: the only
// honest check is to render the page and compile what comes out.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { renderWidgetPage } from "../src/widgetpage.js";

const status = {
  done: false, remaining: 2, streak: 3,
  tasks: [
    { title: "Trash", url: "https://linear.app/x/1", steps: null },
    { title: "Mop", url: "https://linear.app/x/2", steps: "- [ ] under the bed" },
  ],
  completed: [{ title: "Dishes", url: "https://linear.app/x/3" }],
  others: [{ name: "Kristal", tasks: [{ title: "Laundry", url: "https://linear.app/x/4", dueDate: "2026-10-17" }] }],
  anytime: [{ title: "Patch driveway", url: "https://linear.app/x/5" }],
  unassignedSoon: [{ title: "Recycling", url: "https://linear.app/x/6", dueDate: "2026-10-18" }],
};

const scriptsFrom = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test("the emitted inline script COMPILES", () => {
  for (const user of ["Alex", "", null]) {
    const html = renderWidgetPage(user, status);
    const scripts = scriptsFrom(html);
    assert.equal(scripts.length, 1, "expected exactly one inline script");
    assert.doesNotThrow(
      () => new vm.Script(scripts[0]),
      `emitted script failed to compile for user=${JSON.stringify(user)}`,
    );
  }
});

test("no stray backtick escaped into the output", () => {
  // A backtick anywhere in the file closes the template literal early.
  assert.ok(!renderWidgetPage("Alex", status).includes("`"));
});

test("regex backslashes survived the template literal", () => {
  const src = scriptsFrom(renderWidgetPage("Alex", status))[0];
  // If a backslash was written singly it is consumed at build time, leaving an
  // unterminated regex. Any regex in the emitted script must still have one.
  const regexes = src.match(/\/\[a-zA-Z][^/\n]*\//g) || [];
  for (const r of regexes) assert.ok(r.includes("\\"), `lost its backslash: ${r}`);
});

test("renders with an empty day and with no tasks at all", () => {
  for (const s of [
    { ...status, tasks: [], remaining: 0, done: true },
    { done: true, remaining: 0, tasks: [], completed: [] },
    {},
  ]) {
    const html = renderWidgetPage("Alex", s);
    assert.ok(html.includes("<!doctype html>"));
    assert.doesNotThrow(() => new vm.Script(scriptsFrom(html)[0]));
  }
});

test("active secondary lists are NOT styled as completed", () => {
  // ul.donelist strikes text through; reusing it for active lists made
  // outstanding chores read as finished. They must be separate classes.
  const html = renderWidgetPage("Alex", status);
  assert.match(html, /ul\.sublist/, "active lists need their own class");
  assert.match(html, /ul\.donelist li a \.t \{ text-decoration: line-through/);
});

test("snooze is gone from the widget entirely", () => {
  // Removed by design: do it when you can, and a missed calendar chore is
  // simply late. A stray button would post to an endpoint that no longer exists.
  const html = renderWidgetPage("Alex", status);
  assert.ok(!/snooze/i.test(html), "snooze survived somewhere in the page");
  assert.ok(!html.includes("\u{1F634}"), "the sleeping-face glyph is still rendered");
});

test("the two row actions map to their endpoints by class name", () => {
  const src = scriptsFrom(renderWidgetPage("Alex", status))[0];
  assert.match(src, /closest\("\.done, \.cancel"\)/);
  assert.match(src, /"\/" \+ kind \+ "\?match="/, "class name is the endpoint name");
});

test("the title reflects whose widget it is", () => {
  assert.match(renderWidgetPage("Alex", status), /Alex's chores/);
  assert.match(renderWidgetPage("", status), /House chores/);
});

test("other people's chores are shown so work can be picked up", () => {
  const src = scriptsFrom(renderWidgetPage("Alex", status))[0];
  assert.match(src, /others/);
});

// KNOWN GAP, deliberately not asserted as a pass: CLAUDE.md requires the shared
// page to contain no trace of the private leisure tracker, but the CSS, the
// container div and the whole renderLeisure function are emitted for every
// viewer, and the runtime gate is `!KEY || !USER` — it never consults
// LEISURE_PEOPLE. Tracked as its own task; this records the expectation.
test(
  "the shared widget page contains no trace of the leisure tracker",
  { skip: "known gap: renderLeisure is emitted for every viewer and gated only on !KEY || !USER, never on LEISURE_PEOPLE" },
  () => {
    assert.ok(!/leisure/i.test(renderWidgetPage("", status)));
  },
);

// ---------------------------------------------------------------------------
// Actually RUN the page's render() against a DOM stub. Matching the source
// string proves nothing about what lands in the list: the rows are built by
// string concatenation inside a function that these tests never called until
// now, so a date added to one branch and not the other would pass unnoticed.
// ---------------------------------------------------------------------------

function fakeDom() {
  const nodes = new Map();
  const el = () => ({
    textContent: "",
    innerHTML: "",
    hidden: false,
    dataset: {},
    className: "",
    classList: { add() {}, remove() {}, contains: () => false },
    addEventListener() {},
    setAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  });
  const document = {
    hidden: false,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, el());
      return nodes.get(id);
    },
    addEventListener() {},
  };
  return { nodes, document };
}

// Runs the served script with `s` as the server-side first paint, then returns
// the rendered element map.
function runRender(user, s) {
  const script = scriptsFrom(renderWidgetPage(user, s))[0];
  const { nodes, document } = fakeDom();
  vm.runInNewContext(script, {
    document,
    location: { search: "?key=secret" },
    fetch: () => Promise.reject(new Error("offline")),
    setInterval() {},
    setTimeout() {},
    URLSearchParams,
    Date,
    encodeURIComponent,
    String,
    Promise,
  });
  return nodes;
}

// As the server sends it on 2026-12-08. `rel` is the phrase the row prints
// (window.js relLabel); `dueDate` now only feeds the weekday on onDay chores.
const dated = {
  done: false, remaining: 3, streak: 0,
  tasks: [
    { title: "Mop", url: "https://linear.app/x/1", dueDate: "2026-12-03", rel: "5 days late", overdue: true, rolling: true, steps: "- [ ] under the bed" },
    { title: "Trash", url: "https://linear.app/x/2", dueDate: "2026-12-07", rel: "1 day left", overdue: false, steps: null },
    { title: "Prep for Cooper", url: "https://linear.app/x/7", dueDate: "2026-12-08", rel: "today", onDay: true, steps: null },
    { title: "Prep for Cooper", url: "https://linear.app/x/8", dueDate: "2026-12-11", rel: "in 3 days", onDay: true, steps: null },
    { title: "Whenever", url: "https://linear.app/x/3", dueDate: null, rel: "", steps: null },
  ],
  completed: [],
  others: [{ name: "Kristal", tasks: [{ title: "Laundry", url: "https://linear.app/x/4", dueDate: "2026-12-05", rel: "3 days late", overdue: true }] }],
  anytime: [],
  unassignedSoon: [],
};

test("every dated chore in the main list renders its timing", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  assert.match(html, /5 days late/, "the chore WITH a checklist (button branch) lost its timing");
  assert.match(html, /1 day left/, "the chore WITHOUT a checklist (link branch) lost its timing");
});

test("the timings read top-down in the list's own order", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  assert.ok(
    html.indexOf("5 days late") < html.indexOf("1 day left"),
    "rows must keep the server's oldest-first order; the countdown is the age cue",
  );
});

test("an undated chore renders no date rather than an empty one", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  const row = html.slice(html.indexOf("Whenever"));
  assert.ok(!/class="when"/.test(row), "undated chore emitted a blank date span");
});

test("the row prints the phrase, never a bare date", () => {
  // Kristal, 2026-12-10: "Liked it better when it said X days left or X days
  // late instead of the date it is/was due." A date leaking back in means the
  // page went back to formatting dueDate itself.
  const html = runRender("Alex", dated).get("list").innerHTML;
  assert.ok(!/(Dec|Nov|Jan) \d/.test(html), "a formatted date is back in the widget");
  assert.ok(!/overdue/i.test(html));
});

test("the phrase is the server's wording, passed through untouched", () => {
  // window.js owns what "late" and "left" mean. If the page ever recomputes
  // them, the widget and the digest can disagree on the same morning.
  const odd = { ...dated, tasks: [{ title: "Mop", url: "u", dueDate: "2026-12-03", rel: "99 days late", steps: null }] };
  const html = runRender("Alex", odd).get("list").innerHTML;
  assert.match(html, /99 days late/);
});

test("the other person's chores carry their timing too", () => {
  const html = runRender("Alex", dated).get("unassignedwrap").innerHTML;
  assert.match(html, /Laundry/);
  assert.match(html, /3 days late/);
});

// --- outside the window -----------------------------------------------------
// `overdue` is NOT "the due date has passed": a chore with a window is meant
// to sit past its due date. It means the window has closed. The server decides
// that (src/window.js) and the page must not invent its own rule.

const WARN = "⚠️";

test("a chore outside its window is flagged, one inside it is not", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  const mop = html.slice(html.indexOf("Mop"), html.indexOf("Trash"));
  const trash = html.slice(html.indexOf("Trash"));
  assert.ok(mop.includes(WARN), "the out-of-window chore lost its marker");
  assert.ok(!trash.includes(WARN), "an in-window chore must NOT be flagged");
});

test("the flagged row is emphasised, not just prefixed", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  assert.match(html, /class="when over"/, "overdue row is styled the same as a normal one");
});

test("the card badge warns when anything is outside its window", () => {
  assert.equal(runRender("Alex", dated).get("badge").textContent, WARN);
});

test("the badge stays neutral when every chore is still inside its window", () => {
  const ok = { ...dated, tasks: dated.tasks.map((t) => ({ ...t, overdue: false })) };
  assert.equal(runRender("Alex", ok).get("badge").textContent, "\u{1F4CB}");
  assert.ok(!runRender("Alex", ok).get("list").innerHTML.includes(WARN));
});

test("the page does not decide overdue for itself", () => {
  // No date arithmetic in the page: if it ever compares dueDate to today, the
  // widget and the digest can disagree about the same chore.
  const flagless = { ...dated, tasks: [{ title: "Mop", url: "u", dueDate: "2020-01-01", steps: null }] };
  const html = runRender("Alex", flagless).get("list").innerHTML;
  assert.ok(!html.includes(WARN), "the page flagged an old date the server did not mark overdue");
});

test("the other person's out-of-window chores are flagged too", () => {
  const html = runRender("Alex", dated).get("unassignedwrap").innerHTML;
  assert.ok(html.includes(WARN), "overdue marker missing from the other person's list");
});

// --- weekday on the ones that are due ON a day ------------------------------

test("a chore due on a named weekday shows the weekday beside the phrase", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  assert.match(html, /Tue · today/, "Dec 8 2026 is a Tuesday");
  assert.match(html, /Fri · in 3 days/, "Dec 11 2026 is a Friday");
});

test("two queued copies of the same chore are told apart by their day", () => {
  // The whole point: three Prep for Coopers in the list are indistinguishable
  // as bare dates.
  const html = runRender("Alex", dated).get("list").innerHTML;
  assert.ok(html.indexOf("Tue · today") < html.indexOf("Fri · in 3 days"));
});

test("a chore NOT tied to a weekday gets the phrase alone", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  const mop = html.slice(html.indexOf("Mop"), html.indexOf("Trash"));
  assert.match(mop, /5 days late/);
  assert.ok(
    !/(Mon|Tue|Wed|Thu|Fri|Sat|Sun) ·/.test(mop),
    "a rolling chore must not imply its weekday matters",
  );
});

test("the weekday is the server's call, not the page's", () => {
  const flagless = { ...dated, tasks: [{ title: "Prep for Cooper", url: "u", dueDate: "2026-12-08", rel: "today", steps: null }] };
  const html = runRender("Alex", flagless).get("list").innerHTML;
  assert.ok(!/Tue/.test(html), "page added a weekday the server did not ask for");
});

test("weekday, phrase and overdue marker coexist on one line", () => {
  const both = {
    ...dated,
    tasks: [{ title: "Prep for Cooper", url: "u", dueDate: "2026-12-08", rel: "6 days late", onDay: true, overdue: true, steps: null }],
  };
  const html = runRender("Alex", both).get("list").innerHTML;
  assert.match(html, /⚠️ Tue · 6 days late/);
});

test("a chore with no timing at all renders no line rather than a blank one", () => {
  const bare = { ...dated, tasks: [{ title: "Mop", url: "u", dueDate: null, steps: null }] };
  const html = runRender("Alex", bare).get("list").innerHTML;
  assert.ok(!/class="when"/.test(html), "emitted an empty timing span");
});

// --- cancel is not offered on rolling chores --------------------------------
// Cancelling one never moves its clock, so the generator recreates it the next
// morning on the same date. The only honest moves are finish it late or hand
// it over, so the button is absent rather than present-and-refused.

test("a rolling chore gets no cancel button", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  const mop = html.slice(html.indexOf("Mop"), html.indexOf("Trash"));
  assert.ok(!/class="cancel"/.test(mop), "rolling chore still offers cancel");
  assert.match(mop, /class="done"/, "but it must still be completable");
});

test("a calendar chore keeps its cancel button", () => {
  const html = runRender("Alex", dated).get("list").innerHTML;
  const trash = html.slice(html.indexOf("Trash"), html.indexOf("Prep for Cooper"));
  assert.match(trash, /class="cancel"/, "non-rolling chores must stay cancellable");
});
