// Builds Discord messages/embeds (issue events, daily digest, cap warning,
// "all done" celebration, weekly scoreboard) and posts them to webhooks.

import { markPrefix } from "./marks.js";
import { STREAK_FOOTNOTE } from "./streak.js";
import { windowDaysFor, windowLeft, dowOfYmd, relativeDue, relLabel, urgencyKey } from "./window.js";

const COLORS = {
  created: 0x2ecc71, // green
  done: 0x2ecc71, // green
  updated: 0x3498db, // blue
  removed: 0x95a5a6, // grey
  comment: 0x9b59b6, // purple
  overdue: 0xe74c3c, // red
  dueToday: 0xf39c12, // orange
  dueSoon: 0x3498db, // blue
};

// Linear priority is 0..4.
const PRIORITY_LABELS = ["No priority", "Urgent", "High", "Medium", "Low"];

export function formatIssueEmbed(payload) {
  const { action, data } = payload;
  const url = payload.url || data.url || "https://linear.app";
  const id = data.identifier || "Issue";
  const title = data.title || "(untitled)";
  const stateName = data.state?.name;
  const stateType = data.state?.type;
  const assignee = data.assignee?.name;

  let verb, color, emoji;
  if (action === "create") {
    verb = "created";
    color = COLORS.created;
    emoji = "🆕";
  } else if (action === "remove") {
    verb = "removed";
    color = COLORS.removed;
    emoji = "🗑️";
  } else if (action === "update") {
    if (stateType === "completed") {
      verb = "completed";
      color = COLORS.done;
      emoji = "✅";
    } else if (stateType === "canceled") {
      verb = "canceled";
      color = COLORS.removed;
      emoji = "🚫";
    } else {
      verb = "updated";
      color = COLORS.updated;
      emoji = "✏️";
    }
  } else {
    return null;
  }

  const fields = [];
  if (stateName) fields.push({ name: "Status", value: stateName, inline: true });
  if (assignee) fields.push({ name: "Assignee", value: assignee, inline: true });
  if (typeof data.priority === "number" && data.priority > 0) {
    fields.push({
      name: "Priority",
      value: PRIORITY_LABELS[data.priority] ?? String(data.priority),
      inline: true,
    });
  }
  if (data.dueDate) fields.push({ name: "Due", value: data.dueDate, inline: true });

  return {
    title: `${emoji} ${id} ${verb}`,
    description: `**[${title}](${url})**`,
    color,
    fields,
    timestamp: new Date().toISOString(),
  };
}

function mentionFor(name, mentionMap) {
  if (!name || !mentionMap) return null;
  const n = name.toLowerCase();
  for (const [key, id] of Object.entries(mentionMap)) {
    if (n === key || n.includes(key) || key.includes(n)) return `<@${id}>`;
  }
  return null;
}

// Daily digest of today's + overdue chores, grouped by assignee — each person's
// past-due work listed above what's due today. Owners are @-pinged in `content`
// (mentions only notify from content, not the embed).
// `opts.includeAnytime` / `opts.includeUpcoming` let a caller render a smaller
// digest. Both default to ON: the digest only ever sheds a section when the full
// one would be REJECTED by Discord for size — it is not a routine trim.
export function buildDigestMessage(
  issues,
  mentionMap,
  today,
  unassignedSoon = [],
  anytime = [],
  marks = null,
  {
    includeAnytime = true,
    includeUpcoming = true,
    resolved = [],
    windowByTitle = new Map(),
    weekdayTitles = new Set(),
    members = [],
  } = {},
) {
  // Person-first: everything one person owns sits under their own heading, with
  // their past-due work called out above what's due today. A single flat
  // past-due list made it impossible to see your own share at a glance — you
  // had to read every line's owner suffix — and it grows unreadable as older
  // items accumulate, which they now do by design (rarer chores are no longer
  // swept). Grouping also drops the repeated "· Name" from every line.
  const groups = new Map(); // owner name | "Unassigned" -> { overdue[], todayish[], week[] }
  const bucket = (key) => {
    if (!groups.has(key)) groups.set(key, { overdue: [], todayish: [], week: [] });
    return groups.get(key);
  };
  // A template's `grace: N` keeps a chore out of the past-due section for N
  // days after its due date. Past due is a PRESSURE signal, and some chores
  // genuinely have slack — flagging those the morning after is noise that
  // teaches you to ignore the section. The chore still appears, still carries
  // its real due date, and the stats still count it late from that date; only
  // which bucket it sits in changes.
  // A `both` label on an UNASSIGNED chore means "both of us", not "nobody has
  // taken this". Linear allows one assignee, so there is no way to say it in the
  // assignee field; assigning the bot user instead would have invented a third
  // household member that then needed suppressing in the recap, the dashboard,
  // the effort split and the streaks. A label costs nothing outside this render:
  // the chore stays genuinely unassigned, and `stats.js` already counts
  // unassigned work toward the household rather than to a person, which is the
  // right treatment for something neither of us owns alone.
  //
  // Only while unassigned. Claiming one is a deliberate "I will handle this",
  // so once it has an owner it renders for that person like any other chore.
  const windowOf = (i) => windowDaysFor(i.title, windowByTitle, i.dueDate);

  const isShared = (i) =>
    !i.assignee?.name &&
    members.length > 0 &&
    (i.labels?.nodes || []).some((l) => (l.name || "").toLowerCase() === "both");

  // "Dec 7". Built from the ymd parts rather than through Date, because parsing
  // a bare YYYY-MM-DD gives UTC midnight and formatting it back in Eastern
  // lands on the previous day for most of the evening.
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtDate = (ymd) => {
    const [, m, d] = (ymd || "").split("-").map(Number);
    return m ? `${MONTHS[m - 1]} ${d}` : "";
  };
  // Each outstanding chore reads as how long you have, or how long it has been
  // sitting — "2 days left", "4 days late" — rather than the date it landed
  // on. See window.js relativeDue for why "left" is a real number and "late"
  // counts from the due date.
  //
  // A chore whose template names weekdays ALSO gets its weekday, because there
  // the day is the requirement: three queued Prep for Coopers read as
  // "Tue · 3 days left" / "Fri · today" instead of two identical countdowns.
  // Monthly and rolling chores get the phrase alone — a weekday there would
  // imply a day that does not matter. See recurring.js weekdayTitles for why
  // this is not keyed on dayMode.
  //
  // The day name comes from window.js's dowOfYmd rather than a local Date
  // round-trip: a bare YYYY-MM-DD parses as UTC midnight, and reading it back
  // in Eastern lands on the day before for most of the evening.
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dateOf = (i) => {
    if (!i.dueDate) return "";
    const rel = relLabel(relativeDue({ dueDate: i.dueDate, today, windowDays: windowOf(i) }));
    if (!rel) return fmtDate(i.dueDate);
    if (!weekdayTitles?.has?.((i.title || "").trim().toLowerCase())) return rel;
    return `${DAYS[dowOfYmd(i.dueDate)]} · ${rel}`;
  };

  for (const i of issues) {
    // A shared chore goes into EVERY member's bucket, so it reads as "yours"
    // for both of you rather than sitting in a block labelled Unassigned.
    const owners = isShared(i) ? members : [i.assignee?.name || "Unassigned"];
    for (const owner of owners) {
      const b = bucket(owner);
      if (i.dueDate && i.dueDate > today) {
        b.week.push(i); // later this week — its window has not opened
      } else if (i.dueDate) {
        // The window OPENS on the due date and closes `window:` days later.
        // `windowLeft` counts the days remaining including today, and returns 0
        // once the window has closed.
        //
        // The countdown runs from the window's FIRST day, not from the day
        // after the due date. It used to start a day late, which made the
        // digest contradict itself: "Due today" on Wednesday, then "3 days
        // left" on Thursday. A window is a window on every one of its days.
        const left = windowLeft(i.dueDate, today, windowOf(i));
        // left === 1 is the last day of the window, which genuinely IS "due
        // today", so it renders as a plain item with no countdown.
        if (left >= 1) b.todayish.push(i);
        else b.overdue.push(i);
      } else {
        b.todayish.push(i); // undated
      }
    }
  }

  // Who CLEARED something that was on today's board. Without this, finishing
  // your chores removes your heading from the digest altogether — and a missing
  // section reads as "their chores never generated", not as "they are done".
  // That ambiguity is the whole reason this exists.
  //
  // "On today's board" means due today, or overdue and cleared today. A chore
  // due last Tuesday and finished last Tuesday is history, not progress, so it
  // must not inflate the count.
  const clearedToday = clearedTodayMap(resolved, today);

  // Deterministic order, with Unassigned last so it reads as a footer rather
  // than a person. People who cleared everything are included even though they
  // have no outstanding items, which is the point.
  const names = [...new Set([...groups.keys(), ...clearedToday.keys()])].sort((a, b) =>
    a === "Unassigned" ? 1 : b === "Unassigned" ? -1 : a.localeCompare(b),
  );

  // One block per person: past due, today, then what's coming for them. Keeping
  // upcoming inside the person's own block means you read your whole picture in
  // one place instead of scrolling to a separate list and re-finding your name.
  // Warning marks (repeatedly put off, or a detail was missed last pass). Only
  // flagged chores carry anything, so an ordinary day reads exactly as before.
  const mk = (i) => markPrefix(marks?.byId?.get(i.id));

  const sections = [];
  for (const name of names) {
    const { overdue, todayish, week } = groups.get(name) || {
      overdue: [],
      todayish: [],
      week: [],
    };
    const cleared = clearedToday.get(name) || 0;
    if (!overdue.length && !todayish.length && !week.length) {
      // Nothing outstanding. Keep the heading if they actually finished
      // something, so "done" is visibly different from "absent".
      if (!cleared) continue;
      sections.push(
        `**${name}**
✅ *All done — ${cleared} cleared today*`,
      );
      continue;
    }
    const outstanding = overdue.length + todayish.length;
    const parts = [
      outstanding ? `**${name}** — ${outstanding} chore${outstanding === 1 ? "" : "s"}` : `**${name}**`,
    ];
    // THREE headed sections, not one flat list: past due, today, upcoming.
    //
    // A flat list was tried and it is harder to read — nothing tells you where
    // the work you have already failed to do stops and today's begins, so the
    // whole block has to be scanned to find out whether anything is actually
    // wrong. The headings answer that before you read a single title.
    //
    // The split is the window, not the due date: PAST DUE is the chores whose
    // completion window has CLOSED, and TODAY is everything still inside its
    // window — which includes chores dated days ago, because that is what a
    // window means. Those are the same two buckets the embed colour reads, so
    // the colour and the headings can never disagree.
    //
    // Urgency order (window.js urgencyKey) still applies WITHIN each section:
    // the phrase on each line is a countdown, and a countdown column has to
    // run in order or it reads as unsorted.
    const byUrgency = (a, b) => {
      const d = urgencyKey({ dueDate: a.dueDate, today, windowDays: windowOf(a) }) -
        urgencyKey({ dueDate: b.dueDate, today, windowDays: windowOf(b) });
      // Two chores with identical urgency fall back to the date and then the
      // title, so the digest is byte-identical on a re-run rather than
      // depending on whatever order Linear returned.
      if (d) return d;
      return (a.dueDate || "").localeCompare(b.dueDate || "") ||
        (a.title || "").localeCompare(b.title || "");
    };
    const line = (i) => {
      const when = i.dueDate ? ` — ${dateOf(i)}` : "";
      return `• [${i.title}](${i.url})${when}${mk(i)}`;
    };
    // A heading for an empty bucket would be worse than no heading: "Past due"
    // with nothing under it reads for a second as though something is wrong.
    if (overdue.length) {
      parts.push("⏰ *Past due*", ...[...overdue].sort(byUrgency).map(line));
    }
    if (todayish.length) {
      parts.push("📅 *Today*", ...[...todayish].sort(byUrgency).map(line));
    }
    if (includeUpcoming && week.length) {
      // Routine weekly chores are filtered out upstream, so what lands here is
      // the stuff worth a heads-up: ad-hoc, project work, and chores that come
      // round every few months.
      parts.push(
        name === "Unassigned" ? "🔜 *Upcoming — up for grabs*" : "🔜 *Upcoming*",
        ...[...week]
          .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
          .map((i) => `• ${fmtDue(i.dueDate)} — [${i.title}](${i.url})`),
      );
    }
    sections.push(parts.join("\n"));
  }

  // Undated work, oldest first. Nothing else in the digest can surface these —
  // every other list is keyed on a due date — so without this they're invisible
  // until someone goes looking in Linear.
  if (includeAnytime && anytime.length) {
    const lines = anytime.map((i) => {
      const bits = [i.project, i.assignee, i.ageDays != null ? `${i.ageDays}d old` : null].filter(Boolean);
      return `• [${i.title}](${i.url})${bits.length ? ` — ${bits.join(" · ")}` : ""}`;
    });
    sections.push(`🧺 **Anytime** — no due date, grab one if you've got a gap\n${lines.join("\n")}`);
  }

  // Legacy arg: unclaimed work due soon. Now normally empty because the digest
  // pulls the full week above (unassigned included), but kept so an explicit
  // list still renders rather than being silently dropped.
  if (unassignedSoon.length) {
    const seen = new Set(issues.map((i) => i.id ?? i.url));
    const extra = unassignedSoon.filter((i) => !seen.has(i.id ?? i.url));
    if (extra.length) {
      const us = extra.map((i) => `• [${i.title}](${i.url}) — due ${fmtDue(i.dueDate)}`).join("\n");
      sections.push(`🙋 **Unassigned — due this week**\n${us}`);
    }
  }

  // Ping counts span overdue + today's, not just `groups` (which is today-only
  // now) — otherwise a day whose only work is past due would @-mention nobody.
  // Counts cover TODAY + past due only. The week section is context, not a
  // to-do list — folding it in would inflate the number people glance at.
  const perOwner = new Map();
  for (const i of issues) {
    if (i.dueDate && i.dueDate > today) continue; // later this week — not "on you now"
    // A shared chore is on both of us, so it counts toward both pings. An
    // ordinary unassigned chore still pings nobody: there is no one to tell.
    const owners = isShared(i) ? members : i.assignee?.name ? [i.assignee.name] : [];
    for (const name of owners) perOwner.set(name, (perOwner.get(name) || 0) + 1);
  }
  const pings = [...perOwner.entries()].map(
    ([name, n]) => `${mentionFor(name, mentionMap) || name} — ${n}`,
  );

  // Bar color carries meaning: red if anything's overdue, green if nothing's
  // due, otherwise a calm blue.
  //
  // "Overdue" here means past the END of the completion window, the same
  // definition src/window.js gives every other surface. It used to be a raw
  // `dueDate < today`, which was a second, harsher definition hiding in the
  // colour: a chore with six days of window turned the bar red the morning
  // after its due date. The list now says "past due" in a heading and "N days
  // late" on the line, so the bar is no longer the only lateness signal — but
  // it is read at a glance, before any text, so disagreeing with the window
  // would be worse than saying nothing.
  const hasOverdue = issues.some(
    (i) => i.dueDate && i.dueDate < today && windowLeft(i.dueDate, today, windowOf(i)) < 1,
  );
  const color = !issues.length ? COLORS.done : hasOverdue ? COLORS.overdue : COLORS.dueSoon;

  // The date is stated outright. It used to be implied only by Discord's own
  // relative timestamp ("Yesterday at 8:00"), which is useless when scrolling
  // back. The count makes progress legible: the same message shrinking from
  // "4 left" to "1 left" is the point of editing it in place.
  const remaining = issues.filter((i) => !i.dueDate || i.dueDate <= today).length;
  return {
    content:
      `🔔 **Today's chores — ${fmtDue(today)}**` +
      (remaining ? ` · ${remaining} left` : "") +
      (pings.length ? `\n${pings.join(" · ")}` : ""),
    embeds: [
      {
        description: sections.join("\n\n").slice(0, 4000) || "Nothing due today.",
        color,
        timestamp: new Date().toISOString(),
      },
    ],
    allowed_mentions: { parse: ["users"] },
  };
}

// What the digest becomes once everything due is resolved. A distinct, dated
// ✅ line per day means scrolling the channel shows the run of cleared days
// directly — which is the whole reason the digest is edited rather than
// re-posted.
//
// No streak number here on purpose: `choreStreak` excludes today (a streak is a
// record of finished days), so printing it beside "all clear" would read one
// lower than the day you are looking at and disagree with the widget and the
// recap. The column of ✅ dates IS the streak.
export function buildAllClearMessage(today) {
  return {
    content: `✅ **All clear — ${fmtDue(today)}**`,
    embeds: [
      {
        description: "Everything due today is done.",
        color: COLORS.done,
        timestamp: new Date().toISOString(),
      },
    ],
    components: [], // drop the dropdowns; there is nothing left to act on
    allowed_mentions: { parse: [] },
  };
}

// Who cleared something that was on TODAY's board, by name.
//
// "On today's board" means due today, or overdue and cleared today. A chore due
// last Tuesday and finished last Tuesday is history, not progress, and must not
// inflate the count. Exported so the digest's dry run reports the same number
// the renderer used instead of reimplementing the rule.
export function clearedTodayMap(resolved, today) {
  const out = new Map();
  for (const i of resolved || []) {
    const who = i.assignee?.name || "Unassigned";
    const when = i.completedAt || i.canceledAt;
    const onBoard =
      i.dueDate === today || (i.dueDate < today && when && localYmd(when) === today);
    if (!onBoard) continue;
    out.set(who, (out.get(who) || 0) + 1);
  }
  return out;
}

// The Eastern calendar day of a timestamp. Defined here rather than imported
// from recurring.js to keep this module free of that dependency, but it must
// stay the same convention as `localDate` there: an evening completion belongs
// to the day it felt like locally, not to the next UTC day.
function localYmd(iso) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(iso));
  } catch {
    return null;
  }
}

// "2026-07-06" -> "Mon Jul 6"
function fmtDue(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${MO[m - 1]} ${d}`;
}

// A single "Actions" dropdown for the daily digest (multi-select, up to 25):
// "✓ <chore>" marks an assigned chore done; "🙋 <chore>" claims an unassigned
// one (assigns it to whoever picked it). Option values encode action:id:team.
// Requires the digest to be posted by the bot (not a webhook).
//
// `rollingTitles` keeps rolling chores out of the cancel row — see below.
export function buildDigestMenu(issues, soon = [], rollingTitles = new Set()) {
  // Three rows, one job each. Claiming used to be split — unassigned work in
  // the "mark done" row, taking over someone else's in its own — which meant
  // picking something up lived in two different places depending on whether
  // anyone happened to own it. All claiming is now in one row.
  const dones = [];
  const takeovers = [];
  const cancels = [];

  // Option values are `action:issueId`. They used to carry the team id as a
  // third part, but it is the same UUID on every option of every row — 36 bytes
  // repeated up to 60 times on a busy day — and the handler resolves it once
  // from env instead. Descriptions are gone for the same reason: the embed
  // directly above lists every chore with its owner and due date, so repeating
  // that per option bought nothing and cost roughly 3KB. Together these two
  // pushed the message past Discord's total size limit (413 / code 40005) and
  // the digest silently stopped posting.
  for (const i of issues) {
    if (i.assignee?.name) {
      dones.push({ label: `✓ ${i.title}`.slice(0, 100), value: `done:${i.id}` });
      // Rolling chores are deliberately absent from the cancel row: cancelling
      // one never moves its clock, so it reappears the next morning on the same
      // date. Finish it late, or hand it over.
      if (!rollingTitles?.has?.((i.title || "").trim().toLowerCase())) {
        cancels.push({ label: `✖ ${i.title}`.slice(0, 100), value: `cancel:${i.id}` });
      }
      // Options are fixed when the message is posted, so one list serves both
      // people — the handler assigns to whoever actually clicked.
      takeovers.push({ label: `🙋 ${i.title}`.slice(0, 100), value: `claim:${i.id}` });
    } else {
      takeovers.push({ label: `🙋 ${i.title}`.slice(0, 100), value: `claim:${i.id}` });
    }
  }

  // Unclaimed work due later in the week — grabbable ahead of time.
  for (const i of soon) {
    takeovers.push({ label: `🙋 ${i.title}`.slice(0, 100), value: `claim:${i.id}` });
  }

  // Each row stands alone: a day with only unassigned work still gets a claim
  // row even though there's nothing to mark done.
  const row = (id, placeholder, opts) => {
    const o = opts.slice(0, 25);
    if (!o.length) return null;
    return {
      type: 1,
      components: [
        {
          type: 3,
          custom_id: id,
          placeholder,
          min_values: 1,
          max_values: Math.min(o.length, 25),
          options: o,
        },
      ],
    };
  };

  return [
    row("actions-menu", "✅ Mark done…", dones),
    row("claim-menu", "🙋 Claim a chore…", takeovers),
    row("cancel-menu", "❌ Cancel a chore…", cancels),
  ].filter(Boolean);
}

// Returns the CREATED MESSAGE (or null on failure), not just a boolean. The
// digest needs its own message id so it can be re-rendered in place when a
// chore is resolved somewhere other than Discord — the widget, or Linear itself.
// The id used to be thrown away, which is the only reason widget completions
// couldn't update the digest the way the dropdown already did.
export async function postViaBot(env, channelId, payload) {
  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error("Bot message post failed:", res.status, text.slice(0, 600));
    return { ok: false, status: res.status, error: text.slice(0, 600) };
  }
  let message = null;
  try {
    message = JSON.parse(text);
  } catch {
    /* a 2xx with an unparseable body still counts as posted */
  }
  return { ok: true, status: res.status, id: message?.id || null, message };
}

// Edit a message the bot posted. `status` comes back so the caller can tell a
// deleted message (404) from a transient failure and forget the stale id.
export async function editViaBot(env, channelId, messageId, payload) {
  try {
    const res = await fetch(
      `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      console.error("Bot message edit failed:", res.status, await res.text());
      return { ok: false, status: res.status };
    }
    return { ok: true, status: res.status };
  } catch (e) {
    console.error("Bot message edit threw:", e.message);
    return { ok: false, status: 0 };
  }
}

// Weekly recap embed. Leads with **on-time %** because that's the number that
// actually moves week to week; completion % was structurally pinned near the
// same value and made every recap look identical. Cancellations get their own
// count so they can't quietly inflate anything, lateness carries magnitude, and
// there's exactly one actionable line at the bottom.
//
// Deliberately NOT in here: anything from the leisure log. That's one person's
// private tracker and the shared surfaces must contain no trace of it.
export function buildScoreboardMessage(stats) {
  const { people, household, missed, chronic, window } = stats;
  const stamp = new Date().toISOString();
  if (!people.length && !household.total) {
    return {
      embeds: [
        { title: "📊 Weekly recap", description: "No chores were due last week.", color: 0x9b59b6, timestamp: stamp },
      ],
    };
  }

  // "▲ 12 pts" / "▼ 5 pts" against the week before — a number on its own can't
  // tell you whether things are getting better or worse.
  const trend = (d, unit = " pts") =>
    d === null || d === 0 ? "" : d > 0 ? ` ▲ ${d}${unit}` : ` ▼ ${Math.abs(d)}${unit}`;
  const pctText = (p) => (p === null ? "—" : `${p}%`);

  const lines = [];

  // Headline. With nothing scoreable (e.g. every chore cancelled) there's no
  // percentage to lead with, and leading with "—%" in a red band read as a
  // disaster week when nothing had actually gone wrong.
  const scoreable = household.counted > 0;
  if (scoreable) {
    lines.push(`🎯 **${pctText(household.onTimePct)} on time**${trend(household.delta)}`);
  } else {
    lines.push("😌 **Quiet week** — nothing was left to score.");
  }
  const mix = scoreable ? [`${household.onTime} of ${household.counted} on time`] : [];
  if (household.late) mix.push(`⏰ ${household.late} late`);
  if (household.missed) mix.push(`❌ ${household.missed} missed`);
  if (household.canceled) mix.push(`🚫 ${household.canceled} cancelled`);
  if (mix.length) lines.push(mix.join(" · "));
  lines.push("");

  // How late is late? "5 late" treated one day and eighteen days the same.
  if (household.avgLate !== null) {
    const w = household.worst;
    const worst = w && w.daysLate > household.avgLate ? ` — worst: ${w.title}, ${w.daysLate}d late` : "";
    lines.push(`⏰ **Late by ${household.avgLate}d on average**${worst}`);
    lines.push("");
  }

  // Per person — collapsed to one line when the two are close, because three
  // lines implying a race nobody's winning is just noise.
  const scored = people.filter((p) => p.onTimePct !== null);
  const close =
    scored.length === 2 && Math.abs(scored[0].onTimePct - scored[1].onTimePct) <= 10;
  const streakBit = (p) => (p.streak ? ` · 🔥 ${p.streak} clear day${p.streak === 1 ? "" : "s"}` : "");
  if (close) {
    const runs = scored.filter((p) => p.streak);
    lines.push(
      `🤝 **Evenly matched** — ${scored
        .map((p) => `${p.name} ${pctText(p.onTimePct)}`)
        .join(", ")}` +
        (runs.length ? `
${runs.map((p) => `${p.name} 🔥 ${p.streak} clear`).join(" · ")}` : ""),
    );
    lines.push("");
  } else {
    for (const p of people) {
      const head =
        p.onTimePct === null
          ? "nothing to score"
          : `${pctText(p.onTimePct)} on time${trend(p.delta)}`;
      lines.push(`**${p.name}** — ${head}${streakBit(p)}`);
      const bits = [];
      if (p.late) bits.push(`⏰ ${p.late} late${p.avgLate !== null ? ` (avg ${p.avgLate}d)` : ""}`);
      if (p.missed) bits.push(`❌ ${p.missed} missed`);
      if (p.canceled) bits.push(`🚫 ${p.canceled} cancelled`);
      if (bits.length) lines.push(bits.join(" · "));
    }
    lines.push("");
  }

  if (missed.length) {
    const shown = missed.slice(0, 8).map((m) => `• ${m.title} — ${m.who}, due ${fmtDue(m.dueDate)}`);
    if (missed.length > 8) shown.push(`• …and ${missed.length - 8} more`);
    lines.push(`❌ **What slipped**\n${shown.join("\n")}`);
  } else {
    lines.push("🎉 **Nothing slipped** — everything due last week got resolved.");
  }

  // One callout, not a list. A chore missed repeatedly is a scheduling problem,
  // not a willpower problem, so the suggested action is to change the schedule.
  if (chronic.length) {
    const c = chronic[0];
    lines.push("");
    lines.push(
      `👉 **Worth a look:** “${c.title}” has been missed ${c.n}× in the last 30 days.` +
        ` Reschedule it, split it, or drop the cadence — \`/chores help\` has the options.`,
    );
  }

  // Band tracks the headline metric so the colour means something. Previously
  // it read completion %, which almost never left the green band.
  const ot = household.onTimePct ?? 0;
  const color = !scoreable
    ? 0x9b59b6
    : ot >= 85 ? 0x2ecc71 : ot >= 65 ? 0xf1c40f : ot >= 40 ? 0xe67e22 : 0xe74c3c;
  const anyStreak = people.some((p) => p.streak);
  return {
    embeds: [
      {
        title: `📊 Weekly recap · ${fmtDue(window.from)} – ${fmtDue(window.to)}`,
        description: lines.join("\n").slice(0, 4000),
        color,
        timestamp: stamp,
        ...(anyStreak ? { footer: { text: STREAK_FOOTNOTE } } : {}),
      },
    ],
  };
}


export function buildCapWarningEmbed(count, cap = 250) {
  const remaining = cap - count;
  return {
    title: "⚠️ Approaching Linear's free-plan limit",
    description:
      `You have **${count}** active issues. The free plan caps you at **${cap}**` +
      ` (only non-archived issues count).\n\n` +
      (remaining > 0
        ? `**${remaining}** slots left. Archive some completed issues to stay clear — ` +
          `archived issues don't count and you can keep an unlimited number.`
        : `You're at the limit — new issues are blocked until you archive some.`),
    color: 0xe67e22, // amber
    timestamp: new Date().toISOString(),
  };
}

// Long-term stats report from D1 aggregates (see db.queryStats).
export function buildStatsEmbed(stats) {
  const { days, byPerson, missed } = stats;
  const people = {};
  let done = 0;
  let onTime = 0;
  let missedTotal = 0;

  for (const r of byPerson) {
    const p = (people[r.person] ||= { done: 0, onTime: 0, missed: 0 });
    if (r.status === "on_time") {
      p.onTime += r.n;
      p.done += r.n;
      onTime += r.n;
      done += r.n;
    } else if (r.status === "late") {
      p.done += r.n;
      done += r.n;
    } else if (r.status === "missed") {
      p.missed += r.n;
      missedTotal += r.n;
    }
  }

  const total = done + missedTotal;
  const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
  const peopleLines =
    Object.entries(people)
      .map(([n, s]) => `**${n}** — ${s.done} done (${pct(s.onTime, s.done)}% on time) · ${s.missed} missed`)
      .join("\n") || "—";
  const missedLines = missed.length
    ? missed.map((m) => `• ${m.title} — ${m.n}`).join("\n")
    : "—";

  return {
    title: `📊 Chore stats — last ${days} days`,
    description:
      `✅ **${done}** done · ❌ **${missedTotal}** missed · ` +
      `${pct(done, total)}% completion · ${pct(onTime, done)}% on time\n\n` +
      `${peopleLines}\n\n**Most missed**\n${missedLines}`,
    color: 0x9b59b6, // purple
    timestamp: new Date().toISOString(),
  };
}

export async function postToDiscord(webhookUrl, body) {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    console.error(`Discord webhook failed: ${res.status} ${await res.text()}`);
  }
}

// Discord rejects an oversized message with 413 / code 40005, and the cap is on
// the WHOLE payload, not any single documented field: 13,374 bytes was refused
// while 10,568 went through. Nothing exceeded a documented limit, so nothing
// looked wrong — the digest just stopped appearing.
//
// The budget sits under the largest payload known to be accepted, with margin.
export const DIGEST_BUDGET_BYTES = 9500;

export const digestBytes = (payload) =>
  new TextEncoder().encode(JSON.stringify(payload)).length;

// Last resort, only after the content-shedding levels have all been tried: drop
// whole dropdowns, then trim their options. Losing a dropdown is visible and
// every action still has a slash command; a 413 is silent. "Mark done" is never
// dropped.
const SHED_ORDER = ["cancel-menu", "claim-menu"];

export function fitDigestPayload(payload, budget = DIGEST_BUDGET_BYTES) {
  const before = digestBytes(payload);
  if (before <= budget) return { payload, bytes: before, dropped: [], trimmedTo: null };

  let p = payload;
  const dropped = [];
  for (const id of SHED_ORDER) {
    p = {
      ...p,
      components: (p.components || []).filter((r) => r.components?.[0]?.custom_id !== id),
    };
    dropped.push(id);
    if (digestBytes(p) <= budget) break;
  }

  let trimmedTo = null;
  for (const cap of [20, 15, 10, 5]) {
    if (digestBytes(p) <= budget) break;
    trimmedTo = cap;
    p = {
      ...p,
      components: (p.components || []).map((r) => {
        const c = r.components?.[0];
        if (!c?.options || c.options.length <= cap) return r;
        const options = c.options.slice(0, cap);
        return { ...r, components: [{ ...c, options, max_values: Math.min(options.length, 25) }] };
      }),
    };
  }

  console.warn(
    `digest still ${before}B over ${budget}B after shedding sections — dropped ` +
      `[${dropped.join(", ")}]${trimmedTo ? `, options trimmed to ${trimmedTo}` : ""}, ` +
      `now ${digestBytes(p)}B`,
  );
  return { payload: p, bytes: digestBytes(p), dropped, trimmedTo };
}
