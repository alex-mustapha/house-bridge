# Features

The **linear-discord-bridge** is a single Cloudflare Worker that turns a Linear
workspace into a shared household chore system, with Discord as the day-to-day
interface and personal calendars as a passive view. Everything runs on free
tiers (Cloudflare Workers + D1, Linear free, Discord).

- **Linear** holds the data: recurring-chore *templates* (definitions) and the
  actual *chores* (in the House Chores project) plus one-off tasks (Ad Hoc).
- **The Worker** generates chores, posts to Discord, serves slash commands,
  reconciles changes, serves calendar feeds + a stats dashboard, and runs
  maintenance — daily on a cron plus on demand.
- **Discord** is how you interact: a daily digest with an actions dropdown, and
  the `/chores` command for one-off changes.
- **Calendars** (iOS/Google via ICS subscription) show upcoming chores passively.
- **D1** stores long-term analytics, pause history, and rotation-weight overrides.

---

## How it runs

Two entry points in one Worker:

- **`fetch()`** — receives Linear webhooks (real-time events), Discord
  interactions (slash commands + menus), calendar/status/dashboard pages, and the
  keyed toolkit endpoints.
- **`scheduled()`** — the daily cron, **8am Eastern year-round**. Cloudflare
  cron is UTC and ignores daylight saving, so both `0 12 * * *` and
  `0 13 * * *` fire and the Worker drops whichever is not 8am here (exactly one
  is, on any date). Nothing needs hand-editing at the DST boundary.
  Every day: settle expired pauses → **generate + reconcile the window** →
  digest → cap check → auto-archive. **Mondays** add the weekly recap
  (scoreboard → D1 snapshot). **Sundays** refresh template schedule comments.
  Generation runs **daily**, not weekly, so the horizon truly rolls (it used to
  shrink to ~8 days by Sunday), pause expiries and template edits settle within
  a day, and a swept chore is handed back to whoever dropped it the next
  morning. It's idempotent — dedup by team+title+due date means extra runs only
  fill gaps.

All dates — "today", weekday, day-of-month, due dates, streaks — are computed in
**America/New_York** via `Intl.DateTimeFormat`, so they reflect the household's
real calendar day regardless of the UTC cron, and it's DST-safe. (The cron *hour*
is UTC and doesn't shift for DST — see the note in `wrangler.toml`.)

---

## Real-time activity mirror

The Worker mirrors **meaningful** Linear issue changes to Discord as they happen
(via webhooks), deliberately kept quiet:

- **Issue events** — created / completed / canceled / removed, and updates that
  change a **surfaced field** (title, status, assignee, priority, due date) — post
  a color/emoji-coded embed.
- **Comments are never echoed**, and **description-only edits are skipped** — so
  ticking a checklist box, or the bot's own schedule comments, don't spam the
  channel. (Linear's webhook `updatedFrom` tells us which fields changed.)
- **Archive sweeps don't spam the channel.** Archiving fires one Linear
  `remove` webhook per issue, so a 30-issue sweep would post 30 tombstones for
  work finished days ago. Those events are dropped for the chore projects and
  the archiver posts a **single summary** instead ("🗄️ Tidied up 30 finished
  chores…"). Removals in other projects still post; set
  `MIRROR_CHORE_REMOVALS="true"` to get the per-issue ones back.
- **Recurring templates are excluded** from the mirror; any chore labeled
  **`silent`** is skipped too.
- **Per-team routing:** events post to `DISCORD_WEBHOOK_<TEAMKEY>` (e.g.
  `DISCORD_WEBHOOK_CHO`) if set, else `DISCORD_WEBHOOK_DEFAULT`.

Editing a **Recurring template** in Linear (a day/cadence change, or toggling the
`paused` label) doesn't post, but **triggers an immediate reconcile** of the
materialized window (see *Reconciliation*).

---

## Recurring chores (templates)

Recurring chores are defined as **template tickets** in the **Recurring** Linear
project. They're definitions, not chores to do — they stay in Backlog. The Worker
reads them and generates actual chores into **House Chores** (assigned, due-dated,
checklists copied). A 🔁 Schedule comment on each template shows its cadence,
active window, effort, and next dates.

### Labels

| Label | What it does | Use it when |
|---|---|---|
| **frequency** (one) | `daily` `weekly` `biweekly` `triweekly` `semi-monthly` `monthly` `bimonthly` `semi-annually` `annually` | The chore belongs on **a particular day** — a weekday, or a day of the month. Not needed if you use `every:`, but **not deprecated either**: `every:` has no concept of a weekday or a day of the month, so anything anchored to one needs a frequency label. 24 of 43 templates use these. |
| **weekday** (any) | `monday`…`sunday`, for weekly-family cadences | The day itself is part of the requirement — bin collection, a robot's run days, a delivery. Pick several for a chore that happens more than once a week. **Omit** it to make the chore "any day" (due Sunday, or N/week via `count:`). |
| **month** (any) | `january`…`december` | Restricting a chore to certain months, **every year**. On monthly-family cadences it also picks which month(s) the cycle lands on; on any other cadence it fences the chore into a season (a weekly mow chore only May–Sep). Use this rather than `start:`/`end:`, which are a **one-time** window. |
| **day-of-month** (one) | `first` / `middle` / `last` → 1st / 15th / last day | Any monthly-family cadence. Required — without one, a monthly chore has no day to land on. |
| **weekdays-only** | Nudges a weekend landing to the nearest weekday (Sat→Fri, Sun→Mon), never leaving the month | The chore needs somewhere **open**: a bank, a market, an office. Monthly-family only. |
| **on-miss** | `replace` or `skip`, overriding the cadence-derived default | Only to override. The default is usually right: weekly-or-more-frequent → `replace` (the sweep archives the stale copy, a fresh one comes in days), rarer → `skip` (it survives until done). Set `skip` explicitly on something frequent you genuinely still owe; set `replace` on something rare you would rather see reissued than carried. |
| **paused** | Stops generation and **retracts** already-generated future copies | Seasonal or indefinite holds — mowing in winter, a chore for a pet you are not caring for. The source of truth, so it survives a vacation pause. Toggle from Discord with `/chores pause chore:` / `resume chore:`. |
| **silent** | Generates the chore without posting it to Discord | Something that should exist on the board and in the stats, but is not worth an announcement. |
| **both** | The chore shows under **every** member in the digest instead of under Unassigned, and is offered once in the dropdowns | Work the two of you do together, which Linear's single-assignee field cannot express. Leave the assignee empty. |
| any **room** label | Copied onto the spawned chore | Grouping and filtering in Linear (`kitchen`, `bathroom`, `outside`). No effect on scheduling. |

### Description directives

Parsed from the template description, then stripped from the spawned copy. Each
must be alone on its own line.

**Timing — when the chore comes round**

| Directive | What it does | Use it when |
|---|---|---|
| `every: N[d\|w\|m]` | Interval from the **last completion**: `d`=days (default), `w`=weeks, `m`=calendar months | The gap matters but the exact date does not — mop every two weeks, deep-clean monthly. **With no weekday label this makes the chore rolling**, so the clock only moves when you do it. No frequency label needed; `start:` optional. |
| `start: 2026-06-27` | First eligible date; also **anchors** the biweekly / triweekly / every-N-months cycle | You want a cycle to land on a known date and would rather not work out even/odd by hand. Also to hold a new template back until a date. |
| `end: 2026-10-31` | Last eligible date; stops recurring after it | A chore with a genuine end — a course of medication, a project. For a season that returns **every year**, use month labels instead. |
| `week: even`/`odd` (biweekly) or `0`/`1`/`2` (triweekly) | Which cycle of the two or three | Two chores should alternate rather than land together. Usually easier to set `start:` and let it anchor. |
| `dueafter: 2` | Due N days out instead of the day it generates | The chore is *announced* before it is *due* — you want the heads-up early. |
| `count: 3` | "Any day" chore (weekly-family, no weekday label): times per week, auto-spread. 1 → Sun · 2 → Wed/Sun · 3 → Mon/Wed/Fri · 4 → Mon/Wed/Fri/Sun · 5 → Mon–Fri · 6 → Mon–Sat · 7 → daily | It must happen N times a week and you do not care which days. *(Not currently used — and the days it picks are fixed, so this is spread, not flexibility.)* |

**Deadline — how long you get**

| Directive | What it does | Use it when |
|---|---|---|
| `window: 2` | The chore may be done from its due date through N days after it, and **the end of that span is the deadline everywhere**: Past due vs Today in the digest, the `N days left` / `N days late` wording, the list order, the embed colour, the sweep threshold, and whether a completion is stored on-time or late. Capped at 30 | The due date is a **start**, not a deadline. Rule of thumb: roughly how long you would genuinely tolerate it sitting, and **never longer than the chore's own cycle** — a window that outlasts the gap means the chore can never be flagged late. No directive = 0 = the due date is the deadline. |
| `days: rhythm` | The weekday labels are judged at the **end of the week** rather than on the day | The days are a beat *you* chose to spread load, not an external requirement. Default is `days: required` (something outside the house sets the day). Declared, never inferred — nothing in the data tells the two cases apart. *(Not currently used.)* |

> [!NOTE]
> A chore running **more than once a week** gets a window to the end of its week
> automatically, whatever `window:` says. That is why Cook Dinner, Clean the
> Kitchen and Prep for Cooper do not go past-due the morning after each slot — a
> Thursday dinner satisfies Wednesday's, because the week still got its three.

**Effort — how the load is balanced**

| Directive | What it does | Use it when |
|---|---|---|
| `estimate: 30m` | Time (`30m`, `1h30m`, …). Unestimated chores default to 15 min | Always, on anything that is not about 15 minutes. The weekly balance is by effort-adjusted **time**, so an unestimated hour-long chore counts as a quarter of itself and quietly skews the split. |
| `effort: 1..5` | Difficulty (1 easiest, 5 hardest, default 3 = neutral). Multiplies the time cost `0.5×`…`2×` | Time alone misrepresents the chore — a long-but-mindless one (1) or a short-but-grim one (5). Leave it off when the minutes tell the truth. |

**Assignment — who gets it**

| Directive | What it does | Use it when |
|---|---|---|
| `opposite: Change sheets` | Assign the *other* person from that chore's owner on the same day. **Re-checked every run**, not just at generation: a claim, pause cover or debt reassignment on either side used to leave both halves on one person with nothing to notice. A chore someone deliberately claimed (`claimed` label) is never re-split | Two chores that should be done **at the same time by different people**. Put it on one of the pair, not both. **Both halves must be calendar chores** — the lookup is same-date, so two rolling clocks drift apart and the pairing quietly degrades to plain load-balancing. |
| `same: Laundry` | Assign **whoever owns** that chore on the same day | A follow-on that should travel *with* the first rather than away from it — whoever ran the wash also folds. The mirror of `opposite:`. |
| `assign: monday=Kristal, friday=Alex` | Per-weekday fixed owner. Weekdays you do not list fall through to normal rotation, so `assign: friday=Alex` pins only Fridays. Names match loosely | One title is really split by day — "Kristal cooks Mon/Wed, Alex cooks Fri" — and you would otherwise duplicate the template per person. A template-level **assignee** pins every occurrence and wins outright. Live example: *Cook Dinner*. |

Anything else in the description (e.g. a `- [ ]` checklist) is copied onto each
spawned chore.

> [!IMPORTANT]
> The complete directive set is **one regex**, `DESC_DIRECTIVE_RE` in
> `src/recurring.js`. A line that is not in it is not a directive **and is not
> stripped**, so it ships as body text on every spawned chore. Notably there is
> **no `month:` directive** — months come from labels only.

### Calendar vs rolling

Two kinds of chore. The difference is whether a **weekday label** is present:

| | Calendar | Rolling |
|---|---|---|
| Defined by | a cadence label + its selector (`weekly` + `monday`, `monthly` + `first`) | `every: N[d\|w\|m]` and **no weekday label** |
| Next one is due | on schedule, done or not | `N` after the **last completion** |
| Copies can stack up | yes | no — one live instance at a time |
| Swept when missed | if its policy is `replace` | never |
| `✖ not doing it` | offered | **not offered** — cancelling would not move the clock, so the next run would just recreate it. Finish it late, or hand it over. |

A chore with both `every:` and weekday labels is **calendar**, not rolling.
19 of 43 templates are rolling; the rest are calendar.

`opposite:` pairs must stay calendar: the lookup is **same-date**, so two
rolling clocks drift apart and the pairing silently degrades to plain
load-balancing.

---

## 🎬 Watchlist (standalone)

A FIFO queue of films and shows, so there is a top of the list to take from.
**Deliberately separate from everything else here**: it is not in the digest,
not in the chore widget, not in the weekly balance, and it touches no Linear
issue. Its own table, its own command, its own page. The only thing it shares
with the chore engine is the D1 binding.

### Why not just the channel

Links already get thrown into a Discord channel, and that works fine as
*capture*. What a channel cannot do is hold **state**: it has no order, no top,
and no way to say "watched". That is the whole gap this fills.

### Adding things

**Anything posted in `#watchlist` is queued automatically.** A link, a typed
title, or several of either.

| How | When |
|---|---|
| **Post in `#watchlist`** | The main one. Nothing to click. |
| **Right-click a message → Apps → Add to watchlist** | A link posted in some *other* channel. Credit goes to whoever **posted** it. |
| `/watch add title:` | Naming something yourself. A link pasted into `title:` is used as the link. |

**What counts as an entry.** A length rule was the first attempt and it was
wrong in both directions at once — it discarded `Up` and `It`, which are real
films, and queued `lol`. Length is not what separates a title from chatter, so:

| Posted | Result |
|---|---|
| `Sinners` | one entry |
| `Up` / `It` | one entry — short real titles survive |
| `ok` / `lol` / `+1` / 👍 | nothing — chatter stoplist |
| `The Bear` / `Shogun` / `Ripley` on separate lines | **three** entries |
| `https://a/1 https://b/2` | **two** entries |
| `Sinners https://letterboxd.com/film/sinners/` | one entry, your title kept over the page's |
| two lines of prose ending in `.` | nothing — that is someone talking |
| a **reply** to another message | nothing — chatter |
| anything the **bot** posted | nothing — it would compound every cycle |

Multi-line text that is not a list is dropped rather than queued whole: a wrong
entry has to be noticed and dropped, a missing one can just be typed again.

### The sticky panel

**Discord has no Slack-style composer button and no native sticky-to-bottom.**
Its docs list "3 types of commands accessible in different interfaces: the chat
input, a message's context menu, and a user's context menu"; the fourth type,
`PRIMARY_ENTRY_POINT`, is the launcher button beside the text field but exists to
launch an **Activity** (a full embedded iframe app) and its handler is only
settable "for applications with the EMBEDDED flag". Pins go to the pins list, not
the bottom — every bot that appears to anchor a message above the composer is
deleting and reposting it.

So that is what this does. The panel carries **What's next**, **Surprise me** and
**Show the queue**, and is reposted whenever someone posts, so it sits directly
above the text field. Components are keyed by `custom_id` rather than an
interaction token, so they never expire. Replies are ephemeral — the channel is
for links, not for the bot talking to itself — and go through the same renderers
as the slash command, so the panel gets the picker and the suppressed previews
rather than its own copy of either.

> [!IMPORTANT]
> **The panel is itself a new message**, with a fresh snowflake. Re-sticking on
> "any new traffic" therefore makes each repost trigger the next one: a repost
> every cycle, forever, with the channel scrolling itself. The trigger is
> `newFromPeople` — non-bot messages only — counted separately from `scanned`
> for exactly this reason.

It is posted with **`SUPPRESS_NOTIFICATIONS`** (flag `4096`). The content is
identical every time, so a notification for a repost is pure noise. The message
still appears normally; it just does not notify.

Posting comes **before** deleting the old copy, and the delete targets the bot's
own message (which needs no *Manage Messages*, unlike pinning — which is why the
pin failed and this does not). If the delete fails the worst case is a visible
duplicate; the other order would leave the channel with no panel at all. A 404
counts as success — someone removed it by hand, which is the desired state. A
failed repost never fails the sync: the entries are already queued by then.

`/watch-panel?key=` posts the first one or puts it back; `&remove=1` takes it
down for good, `&drop=<id>,<id>` clears strays.

### Reading the queue

`/watch` prints the queue with a **picker**, not buttons. Buttons on a list of
fifteen read as "Not tonight" and "Drop" with nothing selected — the only way to
know they meant the top row was to have written the code. Choosing from the
picker opens that item's own card, where every button names it:

```
✅ Watched · Brotherhood of the Wolf (2002)
```

Labels cap at 80 characters in Discord, so a long title is trimmed and the verb
always survives — an over-long label makes the whole row fail to render rather
than degrade.

> [!NOTE]
> Every watchlist reply sets **`SUPPRESS_EMBEDS`** (flag `4`). Discord unfurls
> *masked* links too, not just bare ones, so a queue of fifteen films rendered
> fifteen poster cards and filled the screen — the list became unreadable at
> exactly the length where having a list matters. Single-item cards also wrap
> the URL in `<…>`, so the text stays safe if it is reused where the flag is not
> set.

### Letterboxd

**There is no API path.** Letterboxd's API is request-only and they state plainly
they are "not granting access for… private or personal projects" or "LLM or
GPT-related use" — a two-person household watchlist is both, so applying would
waste everyone's time.

What they *do* support is **CSV import**, straight to your watchlist, to a list,
or to your account as diary entries. Two exports:

| | |
|---|---|
| `GET /watchlist.csv?key=` | What is still queued — import at [letterboxd.com/watchlist](https://letterboxd.com/watchlist/) |
| `GET /watchlist.csv?key=&kind=diary` | What has been **watched**, with dates — import at [letterboxd.com/import](https://letterboxd.com/import/) |

The diary export is what turns the house list into a Letterboxd *profile* rather
than just a backlog: every item marked watched becomes a dated diary entry.

Both carry **`imdbID`**, which is already extracted from the links people paste,
so nothing is matched by title guesswork. Year is split out of the stored title
(`Digger (2026)` → `Digger` + `2026`) because Letterboxd matches better with it
in its own column — and only when it really is a trailing four-digit year, so
`Alien (Director's Cut)` keeps its name.

> [!WARNING]
> Letterboxd's escaping is **not RFC 4180**. Their docs say to escape a quote
> inside a quoted string "by prefixing them with a backslash", not by doubling
> it — so every standard CSV library writes a file that imports subtly wrong.
> `csvCell` does it their way, and a test asserts the doubled form is *not*
> produced.

### No "watching" state

Removed. A film is watched in one sitting, so an in-progress status was one
nobody would ever set — it only added a button whose meaning you had to stop and
think about. The states are **queued → watched / dropped**, and `setWatchStatus`
rejects anything else so it cannot creep back in as data.

### How new posts get picked up

Discord has **no HTTP event for channel messages**: its webhook events cover app
authorization, entitlements and Social SDK lobbies, and ordinary messages are
Gateway-only, which needs a persistent socket a request-scoped Worker cannot
hold. So this is a poll — but the poll is the *backstop*, not the mechanism:

**`/watch`, `/watch next`, the panel buttons and the page all sync on read.**
The only moment staleness is observable is when someone is looking at the list,
and at that moment it is never stale. A once-daily cron (13:30 UTC, i.e. 8:30am
Eastern, alongside the morning digest) covers the rest, and **`/watch sync`** pulls
everything posted since the last cursor on demand — which is the answer when a
batch goes in at once.

The cursor advances only as far as reading actually got, never to the newest
message in a page — capping a run and then jumping the cursor would drop
everything in between with nothing to show for it. Snowflakes compare as
`BigInt`, since `"9…"` sorts above `"10…"` as text. A failed read leaves the
cursor alone.

The first run marks where the channel is and imports nothing; history is an
explicit one-off (`/watch sync history:100`).

### Titles

Resolved in this order, first answer wins:

| Source | Covers | Needs a key |
|---|---|---|
| **TMDB** `/find/{id}?external_source=imdb_id` | Everything, unreleased titles included | `TMDB_API_KEY` |
| **Wikidata** SPARQL on `P345` | Most things, with real holes | No |
| **`og:title` scrape** of the page itself | Non-IMDb links | No |
| **The IMDb id** (`tt18382850`) | Last resort | No |

TMDB goes first because it maps an IMDb id **exactly** — no title guesswork —
and because Wikidata is the one with the gaps: it returns *no match at all* for
`tt1255953` or `tt18382850`. Without `TMDB_API_KEY` set, the chain behaves
exactly as it did before, starting at Wikidata.

> [!WARNING]
> **IMDb serves bots a `202` with a zero-length body.** Not a 403 — so `res.ok`
> is `true` and a naive scrape looks like a page that simply has no title. This
> is why the scrape leg cannot rescue an IMDb link, and why the chain needed a
> source that answers by id.

Two TMDB key formats are in circulation and they are not interchangeable: a v4
read access token is a JWT and goes in the `Authorization` header, a v3 key is a
short hex string and goes in the query. `titleFromTmdb` sniffs rather than
guesses, and a test asserts a v4 token never reaches the URL — a key in a query
string is the thing most likely to end up in someone's logs.

**The last resort is the id, never the hostname.** `tt18382850` is nobody's idea
of a title, but it identifies the thing, it survives a retry, and it reads as an
obvious placeholder — which `imdb.com` did not.

`retryTitles` has another go at placeholder rows on every sync, since Wikidata
gains entries over time. It is capped at 3 rows, and an IMDb row costs **two**
subrequests rather than one (TMDB or Wikidata, then the page), so the ceiling is
6 against the 50 the sync spends into. It sits **ahead of** the quiet-channel
return: hanging it off new arrivals was backwards, because a title fails and then
nobody posts for days, which is exactly when the retry is wanted.

### Working through it

`/watch` posts the queue, oldest first, with buttons acting on the **top item**
— the only one you can act on without first saying which, which is the point of
a queue:

| Button | Effect |
|---|---|
| ▶️ **Watching this** | marks it in progress; stays visible |
| ✅ **Watched** | out of the queue, stamped with who and when |
| ⏭️ **Not tonight** | to the **back** of the queue, kept |
| ✖️ **Drop** | off the list, not deleted |

`/watch next` gives just the top item. `/watch list show:` views the watched,
dropped or in-progress lists.

> [!NOTE]
> **Skip moves the position, not the history.** `queued_at` is what the order is
> taken on; `added_at` never moves. So a skipped item goes to the back while the
> list still says how long it has *really* been waiting — otherwise skipping
> would quietly launder an item into looking new, and a strict FIFO you can
> cheat is not a queue.

### The page

`/watchlist` — standalone, phone-friendly, tabs for queued / watching / watched
/ dropped. Reading is **keyless** like `/widget` (a list of films gives nothing
away); the action buttons only render when `?key=` is passed, so a bare link is
safe to leave open on a tablet.

### What it deliberately does not do

- **No automatic ingest of the channel.** A Cloudflare Worker holds no gateway
  connection, so it cannot passively watch for new messages. The right-click is
  the answer, not a workaround.
- **No ranking, no voting, no "mood".** Oldest first, and a skip button. The
  honest cost: a documentary added in March surfaces on a Friday night ahead of
  last night's add.

---

## Cookbook — one of every kind

Every recipe is a **real template**, copied verbatim, unless marked
*illustrative*. Check any of them live with `/chores templates chore:<name>`.

### 1. Weekly, on a day that matters — *Trash*

```
Labels       weekly · monday · replace
Assignee     Alex
Description  estimate: 30m

             - [ ] empty all bins
             - [ ] recycling
             - [ ] purge fridge
             - [ ] dog poop
```

The bin goes out Monday because the truck comes Tuesday, so the weekday is a
real requirement. `replace` is explicit but would also be the cadence default —
a missed bin day is gone, and next Monday's is the one that matters. No window,
so Monday is the deadline and it reads as past due on Tuesday. The checklist is
copied onto every spawned copy.

### 2. Several days a week, split by day — *Cook Dinner*

```
Labels       weekly · monday · wednesday · friday · kitchen
Description  estimate: 1h

             assign: monday=Kristal, wednesday=Kristal, friday=Alex
```

Three weekday labels on one template spawn three chores a week, and `assign:`
splits them by day instead of needing one template per person. Days you leave
out would rotate normally. Because it runs more than once a week it gets an
**automatic window to the end of the week**, so a Thursday dinner satisfies
Wednesday's slot rather than reading as a miss.

### 3. A paired chore — *Clean the Kitchen*

```
Labels       weekly · monday · wednesday · friday · kitchen
Description  opposite: Cook Dinner
             estimate: 30m

             - [ ] dishes
             - [ ] wipe counters
             - [ ] sweep/wipe floors
             - [ ] wipe under stove
```

Same three days as Cook Dinner, deliberately **the other person**: whoever
cooked doesn't wash up. The directive goes on one half of the pair only, and
both halves must stay calendar chores — the lookup is same-date. *Nero bath*
does the same thing against *Change sheets*, with `window: 7`.

### 4. N times a week, days unimportant — *illustrative*

```
Labels       weekly
Description  count: 3
             estimate: 20m
```

No weekday label makes it an "any day" chore; `count: 3` spreads it to
Mon/Wed/Fri. Nothing uses this, and it's worth knowing why: the days it picks
are **fixed**, so this is load-spreading, not flexibility. Nothing in the engine
models "three times a week, whichever days suit".

### 5. Every other week — *Change sheets*

```
Labels       biweekly · saturday · bedroom
Description  grace: 4

             estimate: 30m
```

`biweekly` + a weekday runs every second Saturday. Which Saturday comes from
`start:` if present, else the `week: even`/`odd` phase, else even. The 4-day
window means a Wednesday finish still counts as on time.

### 6. Monthly on a day of the month — *Update Monarch*

```
Labels       monthly · last
Assignee     Kristal
Description  estimate: 2h

             grace: 14
```

`last` lands it on the final day of each month. A fixed **assignee** pins every
occurrence to Kristal and skips rotation entirely. A fortnight window suits a
chore whose exact day never mattered.

### 7. Monthly, but it needs somewhere open — *Check investments*

```
Labels       monthly · middle · weekdays-only · paused
Assignee     Alex
Description  estimate: 20m
             effort: 1

             grace: 14

             **Paused 2026-10-17 — superseded by automation.** …
             - [ ] review balances across accounts
```

`middle` is the 15th, and `weekdays-only` nudges it off a weekend — the markets
are shut on the 15th roughly twice a year. `effort: 1` halves its balance cost:
twenty minutes, but mindless. `paused` holds it off the board, and the reason is
written in the body where the next person to wonder will find it.

### 8. Twice a year, in named months — *HVAC filter*

```
Labels       semi-annually · middle · september · march
Description  estimate: 5m

             grace: 14

             - [ ] replace filter
             - [ ] check if we have another filter - if not order replacement
```

The month labels pick which two months the cycle lands on; without them
`semi-annually` would default to Jan & Jul. Five minutes of work, but forgetting
it for a year is expensive — hence a rare cadence with a generous window rather
than a frequent chore.

### 9. Once a year, shared — *Taxes*

```
Labels       annually · first · february · both · skip
Description  grace: 45
```

`both` puts it under each of you in the digest instead of under Unassigned,
which is how a genuinely joint chore is expressed — Linear allows only one
assignee, so leave it empty. `skip` is explicit and matters more here than
anywhere: an annual chore that got swept would silently skip **the whole year**.

> This one also shows the single live example of the 30-day cap: `45` is
> **silently read as 30**.

### 10. Rolling, in days — *Brush Nero*

```
Labels       skip
Description  every: 3d

             To be done outside. Use curry comb in circular motions …
```

No frequency label and no weekday: the next one is due three days after the
**last completion**, so the clock only moves when you actually brush him. Never
swept, and `✖ not doing it` is not offered. `skip` is explicit because
`every: 3d` is inside the weekly threshold and would otherwise default to
`replace`.

### 11. Rolling, in months — *Oil change + regular maintenance*

```
Labels       (none)
Assignee     Alex
Description  every: 6m

             grace: 14
             estimate: 1h
             effort: 2

             - [ ] oil + filter
             - [ ] reset the service light
             …
```

`every: 6m` is six calendar months from the last completion — the right shape
when the gap matters and the date doesn't. `effort: 2` discounts an hour that is
mostly waiting. *Deep clean bathroom* (`every: 1m`, `grace: 7`) is the same
pattern at a monthly interval, and one of the eight converted from calendar to
rolling in Dec 2026.

### 12. Seasonal — *Mow lawn*

```
Labels       biweekly · saturday · outside · paused
Assignee     Alex
Description  week: odd
             estimate: 45m

             grace: 10
```

`week: odd` picks which of the two Saturdays. `paused` is the right tool for a
season whose boundaries move with the weather: you toggle it from Discord
(`/chores pause chore:Mow lawn`) rather than editing dates. Month labels
(`april`…`october`) would also work and need no intervention, but can't be
nudged when spring comes late.

### A note on `grace:` vs `window:`

Most live templates still say `grace:`. They behave identically — same regex,
same field — so there is nothing to fix urgently; `window:` is just the honest
name. Rename as you touch them.

---

## Generation & assignment

- **Horizon:** the Worker materializes chores up to **`GEN_HORIZON_DAYS`** ahead
  (default **14**). A larger horizon is a **one-time fill** — because generation
  dedups by `(team, title, due date)`, later runs only create the new far days.
- **One-time fill safety:** each run creates at most **`GEN_MAX_CREATES`**
  (default 40) chores to stay under the Worker's 50-subrequest limit. A big
  initial fill reports "N still to create — run `/chores sync` again to finish";
  normal weekly runs never hit it.
- **Assignment is rotation-first.** Each chore **title alternates owner every
  occurrence** — whoever did it last doesn't get it next time. This is the
  primary rule, so no one gets the same chore two cycles running, and it holds
  across a whole horizon fill (the last-owner state updates as the window is
  planned, not just from a pre-run snapshot).
- **Load balancing is a tiebreak only.** Effort-adjusted time
  (`cost = estimate × effortMultiplier(effort)`, compared as `cost / weight`)
  now decides only titles with **no rotation history** — a brand-new chore.
  Member weights still come from `ROTATION_WEIGHTS` (default
  `Alex:60,Kristal:40`) with overrides via `/chores weight`. *Consequence:*
  strict alternation can leave weighted minutes uneven; that's the intended
  trade — predictable turns beat a balanced ledger.
- If the person whose turn it is is **paused** that day, the other covers, and
  the turn passes normally on the next occurrence.
- **You keep what you drop.** When a chore is swept for going past due (the
  `replace` policy), the **next instance goes back to whoever let it slip**,
  overriding the rotation turn — otherwise missing a chore *rotated it away*
  from you and handed it to the other person. It applies to exactly one
  occurrence; after that normal alternation resumes. Works whether the next
  instance is generated by that same run or was already materialized (with a
  two-week horizon it usually already exists). Skipped if the debt owner is
  paused that day — a cover shouldn't inherit someone else's debt — and not
  tracked at all for pinned, `assign:` or `opposite:` chores, whose owner is
  already decided.
- Put an explicit **assignee** on a template to **pin** that chore to one person
  (it then never rotates) — the supported way to make a chore "sticky".
- Use **`assign:`** to pin *particular weekdays* to particular people while
  leaving the rest rotating. Any title that's hand-managed this way (template
  assignee, `assign:`, or `opposite:`) is skipped by `/chores reshuffle` and
  `/chores weight`, so manual arrangements are never reshuffled away.
- `opposite:` pairs still assign the other person from the paired chore.
- **Miss policy — defaults from the cadence.** A missed chore is only wiped if it
  comes round **weekly or more often** (`daily`, `weekly`, or `every: N` with a
  period ≤ 7 days); the next one is close enough that archiving the overdue copy
  loses nothing. **Everything rarer defaults to `skip`** — biweekly, monthly,
  annual and the rest are **left standing as overdue until actually completed**,
  because forgiving them means skipping a whole cycle.
- **Sweep threshold:** a `replace` chore is only swept once it's
  **`max(SWEEP_GRACE_DAYS, its own window + 1)`** days past due — default 7 — so
  everything gets the same week to slip regardless of which weekday it falls on.
  (Before, the sweep ran Mondays only and tested "past due at all", so a Sunday
  chore got ~1 day and a Monday chore got 7.) Set `"0"` to fall back to each
  chore's own window alone.
  A template's `window:` can only **extend** the sweep threshold, never shorten
  it: archiving a chore the digest is still showing as "not yet late" would put
  two surfaces in contradiction on screen.
- `/chores sync` skips the sweep entirely, so a manual run never archives a
  not-yet-done chore.
- An explicit **`skip`** / **`replace`** label on a template always wins, so any
  single chore can opt out either way. `/describe` reports `onMissSource` —
  `label` or `default (cadence)` — so you can see which applied.
  > ⚠️ Archiving is **not** completing. A `replace` chore still open and past due
  > is archived *unfinished*: it leaves active views with no record in Discord.
  > (The weekly recap does count it — it reads archived issues deliberately.)
  > If a frequent chore must nonetheless survive being missed, label it `skip`.

---

## Reconciliation (keeps the materialized window honest)

With a long horizon you can't wait for "next week" to fix the schedule, so
changes reconcile the already-generated chores — usually **immediately**:

| Change | Effect on existing chores | When |
|---|---|---|
| Template **day/cadence** edit | archive the stale day + create the new one | Linear webhook (instant) · Monday · `/chores sync` |
| **`paused` label** added | archive its future not-yet-started copies | webhook · Monday · sync |
| **`paused` label** removed | regenerate its upcoming copies | `/chores resume chore:` · webhook · Monday |
| **Global pause** | archive the window's chores + spawn Vacation Prep | `/chores pause everyone:true` (instant) |
| **User pause** | **reassign** that person's chores to the other, in place | `/chores pause user:` (instant) |
| **Resume** | clear the hold, make catch-ups, refill, rebalance | `/chores resume` (instant) |
| **Weight change** | reassign future rotating chores to match the new split | `/chores weight` (instant) |
| Template **deletion** | *(not reconciled — orphans linger; no prune)* | — |

Reconciliation only ever touches **future, not-yet-started** chores; past-due and
in-progress ones are left alone. Reassignments/rebalances are in place (no
delete/recreate), capped at `GEN_MAX_CREATES` per run.

---

## Catch-up chores (rare chores survive a pause)

A pause normally *forgives* skipped chores. But anything **monthly or rarer**
(`monthly`, `bimonthly`, `semi-annually`, `annually`, and any `every: Nm`) that
had ≥1 occurrence inside a **global** pause window owes **one** make-up when you
return — you shouldn't lose the once-a-month maintenance over a vacation.

- Fires on **`/chores resume`** and on the **Monday cron** for dated pauses that
  expired on their own.
- One make-up per chore (not one per skipped day), idempotent, due the return day.
- Assigned to the template's **fixed owner** if it has one, else **unassigned &
  claimable**. Marked "🧺 Catch-up after the … pause".
- Daily/weekly/biweekly/triweekly/semi-monthly chores are **forgiven** (no make-up).

---

## Pausing — two mechanisms

| | Per-chore (seasonal) | Global / per-person (transient) |
|---|---|---|
| **Trigger** | `/chores pause chore:<name>` | `/chores pause everyone:true` / `/chores pause user:<name>` |
| **Stored as** | the `paused` **label** on the template | a **D1 row** (with date window) |
| **Duration** | indefinite (until removed) | `from:`/`to:` window, or open-ended |
| **Cleared by** | `/chores resume chore:` | `/chores resume` (± `user:`) |
| **History** | one comment per pause→resume cycle | soft-cleared D1 rows, shown by `/chores pauses` |

- **Guardrail:** a pause with no `user:` **refuses** unless you pass
  **`everyone:true`** — a global pause archives *every* chore in the window, so it
  can't be triggered by accident (e.g. forgetting `user:`).
- **Global** pause archives the window and spawns the **Vacation Prep** checklist
  (`VACATION_PREP_TITLE`, unassigned, due the pause start).
- **User** pause = "the other person covers": the paused person's in-window chores
  are **reassigned in place** to the other, and future generation drops them from
  rotation. On resume the window is **rebalanced** to fold them back in.
- A global vacation pause/resume **does not** touch a `paused` label, so seasonal
  chores survive a vacation cycle.
- **Dates are strict `YYYY-MM-DD`** — a malformed `from:`/`to:` is rejected.

---

## Discord slash commands

Autocomplete suggests real chores/people as you type. Run `/chores help` in
Discord for the in-channel version. **After editing commands, re-register** (hit
`/register-commands?key=<CRON_KEY>`).

**View**
```
/tasks [user:<name>]            your (or someone's) open chores
/project project:<name>         open issues in a project
/unassigned                     open chores with no assignee
```

**Pause / resume**
```
/chores pause everyone:true [from: to:]   pause the whole household (vacation)
/chores pause user:<name> [from: to:]     opt one person out (other covers)
/chores pause chore:<name>                take one chore off-radar (paused label)
/chores resume [user:|chore:]             clear holds / un-pause a chore
```

**Day-to-day**
```
/chores done chore:<name>                 mark a chore done
/chores claim chore:<name> [assignee:]    take ownership (default: you)
/chores unclaim chore:<name>              drop one of your chores to unassigned
/chores skip chore:<name>                 skip the current copy (returns next cycle)
/chores add title:<…> [due:] [assignee:]  add a one-off chore (→ Ad Hoc, no due date by default)
```

**Info & tuning**
```
/chores pauses                            what's currently paused (+ history)
/chores weight [user: value: reset:]      view/skew the rotation load (rebalances the window)
/chores calendar                          calendar-subscription links
/chores sync                              re-run generation now (idempotent; fills the horizon)
/chores help                              the command reference
```

`done` / `claim` / `unclaim` / `skip` search both **House Chores** and
**Ad Hoc**. `claim` autocomplete lists only unassigned chores; `unclaim` lists
only your own. Ownership is matched by Linear **user id**, not name.

---

## Daily digest & actions dropdown

- The daily cron posts the chore digest to the due channel as **one block per
  person**, each with up to three parts:
  - **⏰ Past due** — chores whose **completion window has closed**.
  - **📅 Today** — everything still inside its window, which includes
    chores dated days ago: that is what a window means. Undated work sits here
    too.
    > The split is the window, not the due date — the same two buckets that
    > pick the embed's bar colour, so the colour and the headings cannot
    > disagree. An empty bucket gets no heading, since "Past due" with nothing
    > under it reads for a second as though something is wrong.
  - In both, each line says **how long you have or how long it has been
    sitting** — `today`, `2 days left`, `4 days late` — rather than the date it
    landed on. `left` is the days remaining in the window, so it is the figure
    that decides whether to do it now; `late` appears only once the window has
    closed, and counts from the **due date**, because that is the date written
    on the chore. A chore whose template names weekdays also carries the
    weekday (`Tue · 3 days left`), since there the day is the requirement.
    One phrasing, from `window.js` — the widget prints the same words.
  - **Order inside each section is that same number**: most overdue at the top
    of Past due, least slack at the top of Today, undated last. So a chore due
    today with no window sits **above** one due today with a week of window,
    and the column reads top-to-bottom. Ties fall back to date then title, so
    two runs render identically.
  - **🔜 Upcoming** — what's coming for them, dated, to the **end of the
    current calendar week** (Mon–Sun). Monday shows Mon–Sun, Friday shows
    Fri–Sun, Sunday shows only Sunday. A rolling 7-day window put next
    Monday's chores in front of you on the quietest day of the week and
    blurred where one week ended and the next began. `WEEK_LOOKAHEAD_DAYS`
    is a ceiling on this, not the window itself.
  An *Unassigned* block carries the same structure; its upcoming list is
  labelled **"up for grabs"** so spare-time work is visible.
- **Warning marks on chore lines.** Both are derived, so there's nothing to add
  at generation time and nothing to clean up:
  - **⚠️ slipped last time** / **🔴 slipped N×** — the previous occurrence(s)
    went unfinished. Independent of the on-miss policy: a `replace` chore's
    missed copy was archived and a `skip` chore's is still open, but either way
    it's being put off. Escalates on repeats, because one slip is normal and
    two in a row is the actual problem. **Canceled doesn't count** — deciding
    not to do something is a choice, and treating it as a slip would punish
    using ✖ honestly.
  - **🔍 check the checklist** — someone noticed the last pass left a detail
    out. Raised with `/chores needswork chore:<name> [note:]`, which looks up
    who last *completed* that chore and aims the reminder at them. **The chore
    stays done** — nothing reopens. It shows only on that person's next
    occurrence (if the chore rotates away, the other person sees nothing) and
    clears when **they** complete it again; their partner doing it doesn't
    discharge it. Only the soonest matching occurrence carries it.
- **🧺 Anytime** — the two oldest **undated** open issues, with project, owner
  and age. Every other list in the system is keyed on a due date, so undated
  work is otherwise invisible until someone goes looking in Linear. Ranked by
  age alone: no priority field to hand-maintain. Appears in the digest and the
  widget; Recurring templates and backlog items are excluded.
- **Routine chores are filtered out of Upcoming.** Anything recurring as often
  as `PREVIEW_HIDE_CADENCES` (default `daily,weekly`) is hidden from the
  forward view — previewing *Cook Dinner* for Wed/Fri/Mon tells you nothing and
  buries the rest. What's left is what you'd otherwise forget: **ad-hoc tasks,
  project work, and chores that come round every few months.** Add `biweekly`
  to also hide every-other-week chores. Today and past due are never filtered.
  > This threshold is deliberately **separate** from the on-miss cadence rule,
  > so quieting the preview doesn't change what the sweep archives.
- **⏰ Past due** is its own section at the top, most overdue first, each line
  showing how many days late the chore is and who owns it. Chores are allowed to slip — the point is that
  slipping stays *visible daily*, instead of being noticed only when the sweep
  makes it vanish. @-mention counts include past-due work, so a day with
  nothing new still pings whoever's carrying something.
- When `DISCORD_BOT_TOKEN` + `DISCORD_DUE_CHANNEL_ID` are set, the digest is posted
  **by the bot** with a single **actions dropdown** (multi-select, up to 25): pick
  "✓ &lt;chore&gt;" to mark an assigned chore done, or "🙋 &lt;chore&gt;" to claim an
  unassigned one. Falls back to a plain webhook digest (no menu) otherwise.
- A second dropdown, **"Not doing it…"**, cancels a chore instead: it clears off the
  list but is recorded as **canceled**, not done. Separate menu rather than extra rows
  in the first one — a select caps at 25 options and a busy day would overflow.
- **Three dropdowns, one job each:** **✅ Mark done…**, **🙋 Claim a chore…**, **❌ Cancel a chore…**. All claiming lives in the middle row —
  unclaimed work *and* chores currently assigned to someone — so picking
  something up is always in the same place rather than depending on whether
  anyone happened to own it. A select's options are fixed when the message
  posts, so one list serves both people; the handler assigns to whoever
  clicked. Rows appear independently, so a day of only unassigned work still
  gets a claim row. Claiming only **assigns** — it never completes anything. It does add a
  `✓` entry to **Mark done** on the same message, so the chore can be ticked
  off later without waiting for tomorrow's digest.
- **Claiming always announces in the due channel**, wherever it happened —
  digest dropdown, `/chores claim` in any channel, or the widget's 🙋. Taking
  someone's chore @-mentions them (`🙋 **Kristal** claimed **X** from @Alex`);
  picking up unclaimed work doesn't, since there's nobody to tell. `/chores
  claim` replies ephemerally and lets that one notice be the public record,
  rather than posting into whichever channel you happened to type in.
- **Every dropdown action confirms in the chores channel** when it completes —
  `✅ Kristal marked Clean the Kitchen done`, `❌ Alex cancelled Trash`, and the
  existing claim notice. Posted with the bot token, so it is **independent of
  the interaction**: it lands even if the interaction response is late, lost, or
  its token has expired. That's the durable record of what happened; the message
  rewrite is just the convenience.
- **Dropdown actions are acknowledged immediately, then done in the
  background.** A single claim costs roughly seven Linear round-trips (resolve
  the caller, read the issue, assign, tag it `claimed`, look up names to
  announce) and Discord times an interaction out after **3 seconds** — the work
  was finishing fine, the acknowledgement just arrived too late. The digest
  message is rewritten once the work completes; if it fails, an ephemeral note
  says so rather than leaving the click looking like it did nothing.
- *Why a menu, not emoji reactions:* reactions need a persistent Discord Gateway a
  serverless Worker can't hold; menu/button interactions arrive over the same HTTP
  path as slash commands.

---

## Calendars (ICS subscription)

The Worker serves read-only calendar feeds you subscribe to once; your calendar
app polls them and stays in sync. `/chores calendar` prints the URLs.

- **`/cal/alex.ics`**, **`/cal/kristal.ics`** — that person's assigned dated work.
- **`/cal/unassigned.ics`** — unassigned dated work anyone can grab.
- Feeds cover **all active dated issues workspace-wide** (chores *and* other
  projects like a shed build), excluding only the Recurring templates.
- Each chore is an **all-day event** on its due date with a Linear link and a 9am
  day-of reminder. Rebuilt live on every fetch, so it reflects the current
  schedule automatically.
- **Apple** honors a refresh interval (set it hourly). **Google** refreshes
  subscribed URLs on its own slow schedule (up to ~24h); on Android, subscribe via
  **ICSx⁵** to control the interval.

---

## Stats dashboard

- **🔍 Needed another pass** — how often each chore was flagged as done-but-
  incomplete, and who it landed on. Notes are stored **append-only**, so this
  counts every time it was raised rather than only whether one is currently
  outstanding — completion % can't see work that was finished but not finished
  properly, and this is the counterpart.
- **`/dashboard`** — a mobile-friendly, dark, keyless page (Chart.js): completion
  %, on-time %, done count, current streaks, per-person stacked bar, **effort
  split** (effort-adjusted minutes), and most-missed. A range bar switches
  **7 / 30 / 90 / 365** days (`?range=`). Reads from D1, so history survives
  Linear archiving. A link is pinned in **#recap** (`/pin-dashboard`).
- **Completion trend is one line per person**, on shared buckets, with the
  household as a faint dashed reference behind them. An individual's improvement
  shows on their own line instead of being averaged into a single number. A
  bucket with nothing due plots as a gap, not a misleading 0%.
- **How late, not just late.** A lateness panel buckets every resolved chore by
  *how many days* past due it was completed — `On time · 1 day · 2–3 · 4–7 · 8+ ·
  Never done` — plus average / median / worst days late, and the same per person.
  One day late and two weeks late are very different, and the old binary
  late/on-time split treated them identically. Computed from the `due_date` and
  `completed_date` already in D1, so existing history populates it immediately.
  Lateness is measured from the **end of the chore's window** (see
  `window:` above), so slack is never restated as failure.

### 🎮 Chores before leisure (private)

An opt-in personal habit tracker — *was my own time earned?* — deliberately kept
out of the shared surfaces.

- **`/chores leisure [note:]`** logs that you're starting leisure. It records the
  time, how many of **today's** chores were still open, and whether your slate
  was clear. The reply is **ephemeral** — only you see it, nothing reaches the
  channel.
- **Clear** means today's chores are done. Older past-due items are counted and
  reported separately, so a months-old one-off can't make a clear slate
  permanently unreachable.
- The dashboard panel renders **only** for `/dashboard?user=<name>`. The link
  pinned in Discord has no `user`, and the shared page contains no trace of the
  feature — not the panel, not the data, not even the script.
- Shows clear-slate %, the current run of clear starts, a trend on the same
  buckets as the chore trend, and recent sessions.
- **Opt-in per person** via `LEISURE_PEOPLE`. This is personal habit tracking,
  not a household metric — the backstop never files a "missed" day against
  someone who didn't ask to be measured. Unset means nobody is auto-logged; the
  slash command and widget button remain available to anyone who uses them.
- **Every day gets a verdict, logged or not** (for people in `LEISURE_PEOPLE`). A second cron at **02:00 UTC**
  (10pm EDT / 9pm EST the evening before) closes out the day for anyone who
  didn't press anything:
  - chores all done → **a win** (doing them came before leisure)
  - chores outstanding → **a miss**
  A manual press always wins — the log never overwrites an existing row for the
  day. Without this an unlogged day vanished entirely (not a win, not a miss),
  and the misses were exactly the ones most likely to go unlogged.
- **Auto rows are timed by the last completion**, not by the cron: a day that
  ended clear is stamped with the moment the list actually emptied, which is the
  honest answer to "when did the evening start". A day that ended with work
  outstanding gets no time, and the wind-down chart skips rows without one — so
  the chart never shows an hour nobody chose. Auto rows are marked `· auto` in
  the dashboard's recent list, and `/leisure-sweep?key=…` runs the same pass on
  demand.
- Rows carry a **`source`** column (`self` today) so an automatic writer —
  Discord presence, a console integration — can log the same shape later with no
  schema change or dashboard rework. Note that Discord presence covers PC, Xbox
  and PlayStation but **not** Switch, and needs an always-on process a Worker
  can't provide.

---

## Phone status (widget + web)

- **`/status?user=<name>`** — JSON: `done`, `remaining`, today's `tasks`,
  `completed` today, `streak`. Keyless.
- **`/widget?user=<name>`** — a styled auto-refreshing page ("Add to Home Screen").
- With `?key=` present the widget shows **✓** (done) and a quieter **✖** (not doing it)
  per chore. Both clear it; only ✓ counts as work completed.
- The widget also lists **the other person's outstanding chores** and anything
  **up for grabs**, so it can answer "is there something I could take off their
  plate?" instead of going blank once your own list is clear. With `?key=`
  present each of those carries a **🙋 take it** button that reassigns the chore
  to you (via `/claim`) and refreshes.
- **Tap a chore on the widget page to expand its checklist** in place, instead
  of opening Linear to find out what "done" actually means. Markdown checkboxes
  render as a list (ticked items shown struck through), other lines as notes,
  with an "open in Linear ↗" link inside the panel. Chores with no checklist
  keep the old straight-to-Linear behaviour.
- **iOS Scriptable widget** (`scriptable-chores-widget.js`).
- **Streak** = consecutive days where every chore due that day was completed
  (no-chore days bridge it; today-in-progress doesn't break it).

---

## Maintenance & analytics

- **Auto-archive:** resolved chores — **completed *and* canceled** — older than
  `CHORE_RETENTION_DAYS` (default 30, set to **7** here) are archived, across
  **both** `CHORES_PROJECT` and `ADHOC_PROJECT`, up to `ARCHIVE_MAX` per run
  (runs 6 days a week, not Mondays). Archiving is **not** deletion: issues stay
  in Linear's archive and D1 keeps the stats — they just stop counting against
  the free plan's 250 active-issue cap. Manual: `/archive?key=…`, or
  `/archive?key=…&dry=1` to preview without touching anything.
  > The per-run budget is **split between completed and canceled**. Completed
  > chores always outnumber canceled ones, so taking them in order would hand
  > the whole allowance to `completed` every run and the canceled backlog would
  > never drain.
- **Cap warning:** posts to the admin channel once active issues reach
  `CAP_WARN_AT` (default 220). *(The 14-day horizon keeps this comfortable; a
  longer one runs much closer to the cap.)*
- **Weekly recap** (Mondays): one embed covering the **finished week ending
  yesterday** (Mon–Sun), so every day in it is final and "missed" is unambiguous.
  - **Household + per-person `done of assigned` and completion %** — a bare
    "2 done" says nothing without the denominator; 2 of 2 and 2 of 12 are very
    different weeks.
  - **Trend vs the week before** (`▲ 12 pts` / `▼ 16 pts`).
  - **What slipped** — the missed chores by name and owner (up to 10), which is
    the part you can act on.
  - **Chore-days clear** replaces the old "N-day streak": it counts days you
    actually had chores and cleared them, so a chore-free week can't build one.
    The old label implied consecutive calendar days and could span a month.
  - Bar colour tracks household completion (green ≥80%, amber ≥50%, red below).
  - Completion is compared in Eastern. **Archived issues are included** — the
    sweep runs daily, and always *before* the recap, so excluding them hid the
    very misses that had just been swept. Canceled issues are still excluded.
  - A chore whose **window is still open is excluded entirely**, rather than
    scored as a miss. The recap covers the week ending yesterday, so without
    this a long window that straddled the week boundary manufactured a false
    miss every cycle. A chore with no window is unaffected: its window closed
    on its due date.
- **Stats (D1):** Monday snapshot of outcomes; query via `/stats?key=…&days=N`.
  The stored `status` is rewritten for the **last 30 days on every run**, so
  changing a chore's `window:` reclassifies the history it applies to instead
  of leaving old rows judged by the old rule.
- **`missed` is derived, not a Linear state.** The Chores team has
  `Backlog · Todo · In Progress · Done · Canceled · Duplicate` — there is no
  *Missed*. A missed chore is inferred in `src/window.js` from absence: no
  completion, not cancelled, window closed. A swept chore is archived with its
  state untouched, so it reads as missed for the same reason. Adding a real
  `Missed` state (Linear type `canceled`, told apart from a true cancellation by
  **name**) was discussed on 2026-12-05 and deliberately **not built** — see
  the note at the end of CLAUDE.md.

---

## Toolkit endpoints (key-guarded with `?key=<CRON_KEY>`)

| Endpoint | Action |
|---|---|
| `/digest` | **Repost today's chore list only** — no generation, no sweep, no archiving |
| `/run-cron` | Run the full daily cron now (digest **plus** generation, sweep, archiving) |
| `/run-week` | Generate the horizon now |
| `/annotate` | Refresh template schedule comments (returns a report) |
| `/archive` | Archive old completed chores now |
| `/scoreboard` · `/stats?days=N` | Post scoreboard / stats |
| `/replace?issue=CHO-12` | Archive + recreate an issue (rotates assignee) |
| `/done?match=<text>` | Mark the best-matching chore done |
| `/cancel?match=<text>` | Cancel the best-matching chore (cleared, **not** counted as done) |
| `/unarchive?issue=CHO-123` | Bring an issue back out of the archive — the undo for a wrong sweep |
| `/claim?match=<text>&user=<name>` | Assign the best-matching chore to that person (powers the widget's 🙋) |
| `/describe?q=<title>` | Diagnose what the engine parses for a template |
| `/delcomment?issue=…&id=…` | Delete a bot-authored comment |
| `/register-commands` | (Re)register slash commands with Discord |
| `/pin-dashboard` | Post + pin the dashboard link in #recap |
| `/capcheck` | Breakdown of what's consuming Linear's free-plan active-issue cap |
| `/botcheck` | Diagnose the bot token / channel for the digest |

**Keyless (read-only, non-sensitive):** `/status`, `/widget`, `/dashboard`,
`/cal/*.ics`. `/interactions` is the Ed25519-verified Discord endpoint.

---

## Security & verification

- **Linear webhooks** — HMAC-SHA256 against `LINEAR_WEBHOOK_SECRET`; bad/absent
  signature rejected (401).
- **Discord interactions** — verified with the app's Ed25519 key
  (`DISCORD_PUBLIC_KEY`) and inherently gated to your guild, so no shared secret.
- **Toolkit endpoints** that mutate or read sensitive data require `?key=<CRON_KEY>`.
  Status/widget/dashboard/calendar are intentionally keyless.

---

## Configuration

**Vars** (`wrangler.toml`): `DUE_LOOKAHEAD_DAYS`, `UNASSIGNED_LOOKAHEAD_DAYS`,
`CAP_WARN_AT`, `RECURRING_PROJECT`, `CHORES_TEAM`, `CHORES_PROJECT`,
`ADHOC_PROJECT`, `ROTATION_WEIGHTS`, `VACATION_PREP_TITLE`, `GEN_HORIZON_DAYS`,
`SWEEP_GRACE_DAYS`,
`GEN_MAX_CREATES`, `PUBLIC_BASE_URL`, `DISCORD_DUE_CHANNEL_ID`,
`CHORE_RETENTION_DAYS`, `ARCHIVE_MAX`. `ROTATION_MEMBERS` and `DISCORD_MENTIONS`
map the two people for rotation and @-pings.

**Secrets** (`wrangler secret put`): `LINEAR_API_KEY` (the "muffin" bot user's
key), `LINEAR_WEBHOOK_SECRET`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`,
`CRON_KEY`.

**Discord channels** (webhook URLs, set as secrets):

| Var | Used for |
|---|---|
| `DISCORD_WEBHOOK_DUE` | Daily digest (fallback when not bot-posting) |
| `DISCORD_DUE_CHANNEL_ID` + `DISCORD_BOT_TOKEN` | Bot-posted digest with the actions dropdown |
| `DISCORD_WEBHOOK_<TEAMKEY>` (e.g. `_CHO`) | Real-time events for that team |
| `DISCORD_WEBHOOK_DEFAULT` | Real-time events fallback |
| `DISCORD_WEBHOOK_ADMIN` | Free-tier cap warning |
| `DISCORD_WEBHOOK_STATS` | Stats posts (falls back to DUE/DEFAULT) |

> **After changing slash commands**, hit `/register-commands?key=…` so Discord
> picks them up. **After deploying**, commit and push.

### Snoozing and rescheduling

There is no snooze. Do a chore when you can; if a calendar chore is missed it
is simply late, and a rolling chore was never on a deadline to begin with.

What remains is the **`snoozed` label**, which exists for dates moved BY HAND.
Dragging a due date in Linear puts a chore on a date its template never
generates — indistinguishable from a stale copy left by a schedule change — so
reconcile would archive it overnight. The webhook tags any hand-made due-date
change, and reconcile skips anything carrying the tag.

A hand-moved chore is still removed if you **pause its template** (future copies
are retracted by design), if a **global pause** covers the new date, or — for
weekly-or-more-frequent calendar chores — if it ends up more than
`SWEEP_GRACE_DAYS` past the date you moved it to.
