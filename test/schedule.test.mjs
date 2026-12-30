// The cadence engine. isDueToday is asked about ONE DAY AT A TIME, which is why
// a date nudged out of its month would skip a whole cycle — that constraint is
// pinned here, along with the weekdays-only nudge and the cadence-derived
// on-miss default.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isDueToday,
  nextOccurrences,
  targetDayOfMonth,
  defaultOnMiss,
  localDate,
  localHour,
  scheduleFromConfig,
  parseDescriptionConfig,
} from "../src/recurring.js";

// Noon UTC is mid-morning Eastern, so the calendar day is unambiguous either
// side of a DST change.
const at = (ymd) => new Date(`${ymd}T16:00:00Z`);
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const wdOf = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

test("localDate reports the Eastern calendar day", () => {
  assert.equal(localDate(at("2026-10-17")).ymd, "2026-10-17");
  // 03:00 UTC is still the previous evening in Eastern
  assert.equal(localDate(new Date("2026-10-17T03:00:00Z")).ymd, "2026-10-16");
});

test("daily is due every day", () => {
  for (const d of ["2026-10-17", "2026-10-18", "2026-02-29"]) {
    assert.equal(isDueToday({ cadence: "daily" }, at(d)), true, d);
  }
});

test("weekly fires only on its weekday", () => {
  const chore = { cadence: "weekly", days: ["saturday"] };
  assert.equal(isDueToday(chore, at("2026-10-17")), true, "Oct 17 2026 is a Saturday");
  assert.equal(isDueToday(chore, at("2026-10-18")), false);
  assert.equal(isDueToday(chore, at("2026-10-24")), true);
});

test("monthly + middle lands on the 15th", () => {
  const chore = { cadence: "monthly", dom: "middle" };
  assert.equal(isDueToday(chore, at("2026-11-15")), true);
  assert.equal(isDueToday(chore, at("2026-11-16")), false);
});

test("start: and end: bound the schedule", () => {
  const chore = { cadence: "daily", start: "2026-10-18", end: "2026-10-20" };
  assert.equal(isDueToday(chore, at("2026-10-17")), false, "before start");
  assert.equal(isDueToday(chore, at("2026-10-19")), true);
  assert.equal(isDueToday(chore, at("2026-10-21")), false, "after end");
});

test("month labels gate every cadence", () => {
  const chore = { cadence: "monthly", dom: "first", months: [4, 10] };
  assert.equal(isDueToday(chore, at("2026-10-01")), true);
  assert.equal(isDueToday(chore, at("2026-11-01")), false);
});

test("interval counts from the start anchor", () => {
  const chore = { cadence: "interval", intervalDays: 3, start: "2026-10-01" };
  assert.equal(isDueToday(chore, at("2026-10-01")), true);
  assert.equal(isDueToday(chore, at("2026-10-04")), true);
  assert.equal(isDueToday(chore, at("2026-10-05")), false);
  assert.equal(isDueToday(chore, at("2026-09-28")), false, "before the anchor");
});

// --- weekdays-only ------------------------------------------------------------
test("weekdays-only: weekend landings move, weekday landings do not", () => {
  let weekend = 0;
  for (const y of [2026, 2027, 2028]) {
    for (let m = 1; m <= 12; m++) {
      const L = { year: y, month: m };
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      for (const dom of ["first", "middle", "last"]) {
        const plain = targetDayOfMonth({ dom }, L);
        const got = targetDayOfMonth({ dom, weekdaysOnly: true }, L);
        const ymd = (d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        const baseWd = wdOf(ymd(plain));
        if (baseWd === 0 || baseWd === 6) {
          weekend++;
          assert.ok(![0, 6].includes(wdOf(ymd(got))), `${ymd(plain)} still weekend`);
          assert.ok(Math.abs(got - plain) <= 2, `${ymd(plain)} moved too far`);
        } else {
          assert.equal(got, plain, `${ymd(plain)} is a weekday and must not move`);
        }
        assert.ok(got >= 1 && got <= last, `${ymd(got)} left its month`);
      }
    }
  }
  assert.ok(weekend > 20, `expected plenty of weekend landings, saw ${weekend}`);
});

test("weekdays-only: Saturday goes back to Friday, Sunday forward to Monday", () => {
  // 2027-05-15 is a Saturday; 2026-11-15 is a Sunday
  assert.equal(targetDayOfMonth({ dom: "middle", weekdaysOnly: true }, { year: 2027, month: 5 }), 14);
  assert.equal(targetDayOfMonth({ dom: "middle", weekdaysOnly: true }, { year: 2026, month: 11 }), 16);
});

test("weekdays-only never leaves the month", () => {
  // 2026-08-01 is a Saturday: cannot go back to July, so forward to Monday 3rd
  assert.equal(targetDayOfMonth({ dom: "first", weekdaysOnly: true }, { year: 2026, month: 8 }), 3);
  // 2026-05-31 is a Sunday: cannot go forward to June, so back to Friday 29th
  assert.equal(targetDayOfMonth({ dom: "last", weekdaysOnly: true }, { year: 2026, month: 5 }), 29);
});

test("weekdays-only is inert without the flag", () => {
  assert.equal(targetDayOfMonth({ dom: "middle" }, { year: 2027, month: 5 }), 15);
  assert.equal(targetDayOfMonth({ dom: "first" }, { year: 2026, month: 8 }), 1);
});

test("a weekdays-only schedule never yields a weekend occurrence", () => {
  const chore = { cadence: "monthly", dom: "middle", weekdaysOnly: true };
  const got = nextOccurrences(chore, 12);
  assert.equal(got.length, 12);
  for (const d of got) assert.ok(![0, 6].includes(wdOf(d)), `${d} is a ${WD[wdOf(d)]}`);
});

// --- on-miss default ----------------------------------------------------------
test("defaultOnMiss: weekly-or-more-frequent is swept, rarer survives", () => {
  assert.equal(defaultOnMiss({ cadence: "daily" }), "replace");
  assert.equal(defaultOnMiss({ cadence: "weekly" }), "replace");
  assert.equal(defaultOnMiss({ cadence: "monthly" }), "skip");
  assert.equal(defaultOnMiss({ cadence: "annually" }), "skip");
  assert.equal(defaultOnMiss({ cadence: "interval", intervalDays: 7 }), "replace", "<=7d is frequent");
  assert.equal(defaultOnMiss({ cadence: "interval", intervalDays: 8 }), "skip");
});

test("nextOccurrences returns ascending dates and honours the skip predicate", () => {
  const chore = { cadence: "weekly", days: ["saturday"] };
  const got = nextOccurrences(chore, 3);
  assert.equal(got.length, 3);
  assert.deepEqual([...got].sort(), got, "must be ascending");
  const skipped = nextOccurrences(chore, 3, (ymd) => ymd === got[0]);
  assert.ok(!skipped.includes(got[0]), "skip predicate must exclude held dates");
});

// --- which UTC trigger is 8am here ------------------------------------------
// Cloudflare cron is UTC and has no daylight saving, so wrangler.toml fires at
// BOTH 12:00 and 13:00 UTC and index.js drops whichever is not 8am Eastern.
// What has to hold is that EXACTLY ONE of them is 8 on any date -- one digest a
// day, never two, never none.

const DIGEST_HOUR_ET = 8; // must match src/index.js
const hoursAt = (ymd) =>
  ["12", "13"].map((h) => localHour(new Date(`${ymd}T${h}:00:00Z`)));

const DATES = [
  "2026-01-01", // deep winter, EST
  "2026-03-07", // the day before spring forward
  "2026-03-08", // spring forward
  "2026-03-09", // the day after
  "2026-07-15", // deep summer, EDT
  "2026-10-31", // the day before fall back
  "2026-11-01", // fall back
  "2026-11-02", // the day after
  "2026-12-24",
  "2027-03-14", // next year's spring forward
  "2027-11-07", // next year's fall back
];

test("exactly one of the two triggers is 8am Eastern, every day of the year", () => {
  for (const ymd of DATES) {
    const hits = hoursAt(ymd).filter((h) => h === DIGEST_HOUR_ET);
    assert.equal(hits.length, 1, `${ymd} fired ${hits.length} times, not once`);
  }
});

test("and it is the later trigger in winter, the earlier one in summer", () => {
  // The whole reason both exist. If this ever inverts, the gate is reading the
  // wrong timezone.
  assert.deepEqual(hoursAt("2026-01-01"), [7, 8], "EST: 13:00 UTC is 8am");
  assert.deepEqual(hoursAt("2026-07-15"), [8, 9], "EDT: 12:00 UTC is 8am");
});

test("the handover happens on the DST dates themselves", () => {
  // Fall back is Nov 1: Oct 31 is still summer, Nov 1 is already winter. The
  // change must land ON the boundary, not a day either side of it, or that day
  // gets two digests or none.
  assert.deepEqual(hoursAt("2026-10-31"), [8, 9], "still EDT");
  assert.deepEqual(hoursAt("2026-11-01"), [7, 8], "EST from the 1st");
  assert.deepEqual(hoursAt("2026-03-07"), [7, 8], "still EST");
  assert.deepEqual(hoursAt("2026-03-08"), [8, 9], "EDT from the 8th");
});

test("a trigger that fires a few minutes late still counts as its own hour", () => {
  // index.js reads event.scheduledTime, not the clock. Pinning the underlying
  // behaviour: 13:00 UTC is hour 13 right up to the turn, so a run dispatched
  // at 13:59 is still the 8am slot in winter.
  assert.equal(localHour(new Date("2026-12-24T13:59:59Z")), DIGEST_HOUR_ET);
  assert.equal(localHour(new Date("2026-12-24T14:00:00Z")), 9, "but 14:00 is not");
});

test("midnight reads as 0", () => {
  assert.equal(localHour(new Date("2026-12-24T05:00:00Z")), 0);
  assert.equal(localHour(new Date("2026-07-15T04:00:00Z")), 0);
});

test("an ICU that renders midnight as 24 is folded back to 0", () => {
  // This runtime's ICU gives "00", so the fold is unreachable here — but
  // workerd is a different build and some ICU versions do render hour12:false
  // midnight as "24". A 24 would never equal any hour a caller compares
  // against, so the run would be dropped silently. Stub Intl to prove the fold
  // actually happens rather than trusting a branch no test can reach.
  const real = globalThis.Intl;
  globalThis.Intl = {
    DateTimeFormat: class {
      formatToParts() {
        return [{ type: "hour", value: "24" }];
      }
    },
  };
  try {
    assert.equal(localHour(new Date("2026-12-24T05:00:00Z")), 0);
  } finally {
    globalThis.Intl = real;
  }
});

test("the leisure backstop lands the previous evening, not the same morning", () => {
  // 02:00 UTC is 9pm EST / 10pm EDT the day BEFORE, which is the whole point:
  // it closes the day that is ending.
  assert.equal(localHour(new Date("2026-12-25T02:00:00Z")), 21);
  assert.equal(localDate(new Date("2026-12-25T02:00:00Z")).ymd, "2026-12-24");
});

// --- rolling beats the miss policy ------------------------------------------
// A frequent rolling chore resolves to `replace` by cadence, but the sweep
// bails on `c.rolling` before it ever reads the policy. The two disagreeing is
// normal, so anything REPORTING whether a chore is swept has to account for
// rolling itself -- /describe's sweptWhenOverdue did not, and filed Litterbox
// (every: 2d) under "swept when missed" in the inventory.

test("a frequent rolling chore defaults to replace but is still never swept", () => {
  const descCfg = parseDescriptionConfig("every: 2d");
  const shape = scheduleFromConfig({ cadence: "interval" }, descCfg);
  assert.equal(shape.rolling, true, "no weekday label + an interval is rolling");
  assert.equal(
    defaultOnMiss({ cadence: "interval", intervalDays: descCfg.intervalDays }),
    "replace",
    "and a 2-day interval is inside the weekly threshold, so the DEFAULT is replace",
  );
});

test("weekday labels keep an interval chore on the calendar", () => {
  const shape = scheduleFromConfig(
    { cadence: "weekly", days: ["monday"] },
    parseDescriptionConfig("every: 2d"),
  );
  assert.equal(shape.rolling, false, "a weekday label means the calendar decides");
});

// --- the cron strings have to agree with wrangler.toml -----------------------
// The watchlist trigger is matched by its EXACT cron string before the
// digest-hour gate. If the constant and the config drift apart, the trigger
// falls through to that gate, which returns early for anything that is not 8am
// Eastern -- so the poll silently never runs and posts just stop being picked
// up, with nothing in the logs saying why.

test("every cron in wrangler.toml is one the scheduled handler recognises", async () => {
  const fs = await import("node:fs");
  const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const line = toml.match(/^crons\s*=\s*\[(.+)\]/m);
  assert.ok(line, "crons not found in wrangler.toml");
  const crons = [...line[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const named = Object.fromEntries(
    [...src.matchAll(/const (WATCH_CRON|LEISURE_CRON) = "([^"]+)"/g)].map((m) => [m[1], m[2]]),
  );
  assert.ok(named.WATCH_CRON, "WATCH_CRON not found");
  assert.ok(named.LEISURE_CRON, "LEISURE_CRON not found");

  for (const key of ["WATCH_CRON", "LEISURE_CRON"]) {
    assert.ok(
      crons.includes(named[key]),
      `${key} is "${named[key]}" but wrangler.toml has ${JSON.stringify(crons)}`,
    );
  }
  // Everything else must be a digest trigger, i.e. land on a whole hour UTC --
  // those are the ones the 8am-Eastern gate is for.
  const digest = crons.filter((c) => !Object.values(named).includes(c));
  assert.equal(digest.length, 2, `expected 2 digest triggers, got ${JSON.stringify(digest)}`);
  for (const c of digest) assert.match(c, /^0 \d+ \* \* \*$/, c);
});

test("the watchlist cron cannot collide with a digest trigger", async () => {
  // scheduled() matches WATCH_CRON by exact string and returns early, so if it
  // were ever set to one of the digest's own trigger strings the digest would
  // silently never run again. This is why it is 13:30 and not 13:00.
  const fs = await import("node:fs");
  const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const crons = [...toml.match(/^crons\s*=\s*\[(.+)\]/m)[1].matchAll(/"([^"]+)"/g)].map(
    (m) => m[1],
  );
  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const watch = /const WATCH_CRON = "([^"]+)"/.exec(src)[1];
  const leisure = /const LEISURE_CRON = "([^"]+)"/.exec(src)[1];

  assert.notEqual(watch, leisure, "watch and leisure share a trigger");
  // Exactly one entry may equal WATCH_CRON: its own.
  assert.equal(
    crons.filter((c) => c === watch).length,
    1,
    `WATCH_CRON "${watch}" appears more than once in crons`,
  );
  // And it must not be an on-the-hour digest-shaped trigger.
  assert.ok(!/^0 \d+ \* \* \*$/.test(watch), `WATCH_CRON "${watch}" looks like a digest trigger`);
});
