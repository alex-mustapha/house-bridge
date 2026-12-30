# linear-discord-bridge

A tiny Cloudflare Worker that sends **Linear → Discord** notifications for a
shared household workspace:

- **Real-time updates** — meaningful issue changes (created / completed / canceled
  / removed, and edits to title, status, assignee, priority, or due date) posted as
  rich embeds, routed per team. Comments and description-only edits (e.g. ticking a
  checklist box) are intentionally **not** echoed.
- **Daily digest** — today's + overdue chores, **grouped by assignee and
  @-mentioning each person**, with an **actions dropdown** (mark done / claim
  unassigned).
- **Recurring chores** — a free replacement for Linear's paid recurring issues,
  authored entirely in Linear, with **effort-weighted 60/40 auto-assignment** and a
  configurable multi-week generation horizon.
- **Calendars + dashboard** — subscribe to per-person ICS feeds; a mobile stats
  dashboard at `/dashboard`.
- **Free-plan cap warning**, **weekly scoreboard**, and a key-guarded **manual
  toolkit**.

Everything here runs on **free tiers** (Cloudflare Workers free plan, Linear free
plan, Discord webhooks). You will not hit a paywall.

> **📖 The full, current feature reference is [FEATURES.md](FEATURES.md)** — it's
> the source of truth for cadences, directives, the `/chores` commands, pausing,
> catch-ups, reconciliation, calendars, and the dashboard. This README covers
> setup and the Discord layout.

> Note: Linear's *native* Discord integration is inbound only (`/linear issue`,
> `/linear search`, `/linear wrap`). It does **not** push updates to Discord.
> This Worker fills that gap. You can run both side by side.

---

## Recommended Discord layout (Layout A)

```
📥 INBOX
   # capture           ← capture chores with /linear issue from your phone
🧹 CHORES
   # chores-activity    ← all chore events (room shown as a label in the embed)
   # done               ← the satisfying "completed" wall
🛠️ PROJECTS
   # projects-activity
   # project-updates    ← weekly status posts
📅 DAILY
   # due-soon           ← morning digest, split by owner + @-mentions; also the
                          default home for the weekly scoreboard
🤖 ADMIN
   # bot-log            ← Worker health + "near 250-issue cap" warnings
```

The scoreboard defaults to `#due-soon`; set `DISCORD_WEBHOOK_STATS` to give it its
own channel.

Rooms (bedroom, bathroom, kitchen…) live as **Linear labels**, not channels —
so the feed stays quiet and the digest tags each item by room. Promote a room to
its own channel later only if it gets noisy enough to deserve one.

Webhook → channel mapping for this layout:
- `DISCORD_WEBHOOK_CHO` → `#chores-activity`
- `DISCORD_WEBHOOK_PRJ` → `#projects-activity`
- `DISCORD_WEBHOOK_DUE` → `#due-soon`
- `DISCORD_WEBHOOK_ADMIN` → `#bot-log`
- `DISCORD_WEBHOOK_DEFAULT` → fallback (point at `#chores-activity` to start)

## Architecture

```
Linear issue/comment event ──webhook──▶ Worker.fetch ──▶ Discord channel webhook
Manual toolkit (HTTP) ───────────────▶ Worker.fetch  ──▶ run cron / run week / replace / scoreboard
Cloudflare cron (daily) ─────────────▶ Worker.scheduled ─┬▶ due-date digest (by owner) ▶ Discord
                                                          ├▶ free-plan cap check ▶ Discord
                                                          └▶ Mondays: generate the week's chores
                                                                     + per-person scoreboard ▶ Discord
```

Why a Worker at all? Linear and Discord webhooks use **incompatible JSON
formats** — you can't point one at the other. The Worker translates between them
and is the thing that runs the daily timer.

---

## One-time setup

### 1. Prerequisites
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
- Node.js + npm.
- Install deps: `npm install`
- Log in: `npx wrangler login`

### 2. Linear workspace
Create a **personal** Linear workspace (keep this separate from any work org),
then create two teams:
- **Chores** — team key `CHO`
- **Projects** — team key `PRJ`

Get a personal API key: Linear → **Settings → Security & access → Personal API
keys** → create one. This is your `LINEAR_API_KEY`.

### 3. Discord webhooks
In your Discord server, create the channels you want (e.g. `#chores`,
`#projects`, `#due-soon`). For each, go to **Channel Settings → Integrations →
Webhooks → New Webhook**, then **Copy Webhook URL**.

You'll map them like this:
- `DISCORD_WEBHOOK_CHO` → `#chores`
- `DISCORD_WEBHOOK_PRJ` → `#projects`
- `DISCORD_WEBHOOK_DUE` → `#due-soon`
- `DISCORD_WEBHOOK_DEFAULT` → fallback for any team without its own webhook

### 4. Set secrets
Pick a webhook secret string (any random value) — you'll reuse it in step 6.

```bash
wrangler secret put LINEAR_WEBHOOK_SECRET     # the random string you chose
wrangler secret put LINEAR_API_KEY            # from step 2
wrangler secret put DISCORD_WEBHOOK_DEFAULT
wrangler secret put DISCORD_WEBHOOK_CHO
wrangler secret put DISCORD_WEBHOOK_PRJ
wrangler secret put DISCORD_WEBHOOK_DUE
wrangler secret put DISCORD_WEBHOOK_ADMIN     # the #bot-log channel
```

(For local dev instead, copy `.dev.vars.example` to `.dev.vars` and fill it in.)

### 5. Deploy

```bash
npm run deploy
```

Wrangler prints your Worker URL, e.g.
`https://linear-discord-bridge.<your-subdomain>.workers.dev`.

### 6. Create the Linear webhook
Linear → **Settings → API → Webhooks → New webhook**:
- **URL**: your Worker URL from step 5
- **Secret**: the same string you set as `LINEAR_WEBHOOK_SECRET`
- **Data change events**: enable **Issues** and **Comments**

Save. Linear now POSTs events to the Worker, which verifies the signature and
forwards them to Discord.

### 7. Recurring chores — authored in Linear (no code)
Each **Monday** the weekly recap reads template tickets from a Linear project and
generates the **coming week's** chores at once (each on its real due day), so the
full week is visible up front and can be done early. To add/change a chore you
just edit Linear — nothing to deploy. (Use `/run-week` to generate on demand,
e.g. to bootstrap mid-week.)

**One-time:** in the **Chores** team, create a project named **`Recurring`**
(must match `RECURRING_PROJECT` in `wrangler.toml`). Filter it out of your normal
views if you like — these are definitions, not chores.

**Per chore:** create a ticket in the `Recurring` project, title it the chore
name, and set the cadence with **labels** (type them in the label picker; Linear
creates them on the fly). The **description** is yours — put a checklist there
and it's copied verbatim onto every spawned chore.

Cadence is set with labels. Put each set in a Linear label **group** where noted
so only one can be picked at a time.

- **`frequency` group** (pick one): `daily`, `weekly`, `biweekly`, `triweekly`,
  `semi-monthly`, `monthly`, `bimonthly`, `semi-annually`, `annually`
- **weekday labels** (ungrouped, pick any): `monday` … `sunday` — used by
  `weekly`, `biweekly`, and `triweekly`
- **month labels** (ungrouped, pick any): `january` … `december` — which month(s)
  for `annually` / `semi-annually` / `bimonthly`. On any other cadence they
  restrict it to those months, every year (a weekly chore only May–Sep).
  **Labels only — there is no `month:` directive.**
- **`day-of-month` group** (pick one): `first` / `middle` / `last` →
  1st / 15th / last day — used by `monthly`, `bimonthly`, `semi-annually`,
  `annually`
- **on-miss** (optional): `skip` / `replace`. **The default comes from the
  cadence** — chores recurring **weekly or more often** (`daily`, `weekly`,
  `every: N` ≤ 7 days) default to `replace`; **everything rarer defaults to
  `skip`**.
  `replace` supersedes the previous copy once it's **past its completion
  window** (so you get the full window to finish on time): the sweep — which
  runs **daily**, not Mondays — **archives** the unfinished copy and the next
  cycle spawns a fresh one. That's fine when the chore comes back in a few days.
  The threshold is `max(SWEEP_GRACE_DAYS, the chore's own window + 1)`, so a
  `window:` can only extend it, never shorten it.
  `skip` is **never swept** — the overdue copy survives until it's actually
  completed, and each new occurrence still generates on schedule, so genuinely
  owed work stays visible instead of disappearing.
  > Why the split: archiving is not completing. Forgiving a missed *weekly* chore
  > costs you a few days; forgiving a missed *annual* one silently skips the
  > whole year. Set the label explicitly to override either way — `/describe`
  > reports `onMissSource` (`label` vs `default (cadence)`) so you can check
  > which applied. Past-due work is listed daily in the digest regardless.
- **`paused` label** (optional): stops generating that chore until you remove it
  — ideal for seasonal chores (pause mowing in winter, resume in spring).

What each frequency does:
- `daily` — every day
- `weekly` — on its weekday labels
- `biweekly` — weekday labels, every other week (`week: even`/`odd` in
  description picks which; default even)
- `triweekly` — weekday labels, every third week (`week: 0`/`1`/`2` in
  description picks which; default 0)
- `semi-monthly` — 1st and 15th
- `monthly` — its day-of-month label, every month
- `bimonthly` — its day-of-month label, every other month (default odd months;
  month labels override)
- `semi-annually` — its day-of-month label, twice a year (default Jan & Jul;
  month labels override)
- `annually` — its day-of-month label, once a year (default January; add a
  `june` label to move it)

Optional description directives (parsed, then stripped from the copied body):
- `week: even` / `week: odd` — biweekly phase; `week: 0`/`1`/`2` — triweekly phase
- `dueafter: 2` — due date N days out (default today)
- `window: 2` — **completion window**: the chore may be done from its due date
  through N days after it, and the end of that span is the deadline everywhere
  (digest, weekly recap, `chore_log` status, monthly review). `grace: 2` is the
  older spelling of the same directive
- `opposite: Change sheets` — assign the *other* person from that chore's owner
  this run (both chores must be due the same day for it to apply)
- `assign: monday=Kristal, wednesday=Kristal, friday=Alex` — a **per-weekday
  fixed owner**, so one template can split a chore across people by day rather
  than needing a separate template each. Weekdays you don't list fall through to
  normal rotation (`assign: friday=Alex` pins only Fridays). A template-level
  assignee pins every occurrence and wins outright. Any chore pinned this way is
  left alone by `/chores reshuffle` and `/chores weight`.
- `start: 2026-06-27` — the first eligible date (nothing generates before it);
  for `biweekly`/`triweekly` it also **anchors** the cycle, so it proceeds every
  2 / 3 weeks from that date (no need to figure out even/odd)
- `end: 2026-10-31` — the last eligible date; stops recurring after it. A
  one-time window — for a season that returns every year, use month labels
- `every: N[d|w|m]` — interval from the **last completion**: `d`=days
  (default), `w`=weeks, `m`=calendar months. No frequency label needed. With no
  weekday label this makes the chore **rolling** (see below)
- `count: 3` — for an "any day" chore (weekly-family, no weekday label): times
  per week, auto-spread. 1 → Sun · 2 → Wed/Sun · 3 → Mon/Wed/Fri ·
  4 → Mon/Wed/Fri/Sun · 5 → Mon–Fri · 6 → Mon–Sat · 7 → every day
- `estimate: 30m` — time (`30m`, `1h30m`); the weekly balance is by
  effort-adjusted time. Unestimated chores default to 15 min
- `effort: 1..5` — difficulty (1 easiest, 5 hardest), a multiplier on the
  time-based cost centred on 3: a long-but-easy chore (1) counts half its
  minutes, a short-but-grueling one (5) double
- `days: rhythm` — the weekday labels are a beat chosen to spread load, not a
  real requirement, so the chore is judged at the **end of its week** instead of
  on the day. Default `days: required` (something outside the house sets the
  day). Declared, never inferred — nothing in the data tells the two apart
- `same: Laundry` — assign **whoever owns** that chore on the same day; the
  mirror of `opposite:`, for a follow-on chore that should travel with the first

> The complete directive set is one regex, `DESC_DIRECTIVE_RE` in
> `src/recurring.js`. A line that is not in it is not a directive **and is not
> stripped**, so it ships as body text on every spawned chore.

Every other label (e.g. `kitchen`) is copied onto the spawned chore.

> **Worked examples of every kind of chore** — weekly, multi-day, biweekly,
> monthly, business-day-only, semi-annual, annual, rolling, paired, split by
> weekday and seasonal — are in
> [FEATURES.md → Cookbook](FEATURES.md#cookbook--one-of-every-kind), each copied
> verbatim from a real template, alongside a *when to use it* note for every
> label and directive.

### Calendar vs rolling

Two kinds of chore, and the difference is whether a weekday label is present:

- **Calendar** — a cadence label plus its selector (`weekly` + `monday`,
  `monthly` + `first`). Generated on schedule whether or not the last one got
  done, so copies can stack up.
- **Rolling** — `every: N[d|w|m]` with **no weekday label**. The next one is
  scheduled from the **last completion**, so the clock only moves when you
  actually do it. Never swept, and `✖ not doing it` is not offered on one:
  cancelling would not move the clock, so the next run would just recreate it.
  Finish it late, or hand it over.

A chore with both `every:` and weekday labels is calendar, not rolling. Frequency
labels are **not** deprecated — anything anchored to a weekday or a day of the
month needs them, since `every:` has no concept of either.

**Auto-assignment (rotation-first).** Set `ROTATION_MEMBERS` to your two members
(names or emails — `wrangler secret put ROTATION_MEMBERS`, e.g. `Alex,Kristal`).
Each chore **title alternates owner every occurrence**: whoever did it last
doesn't get it next time. That's the primary rule, and it holds across the whole
generated window, so nobody gets the same chore two cycles running.

Effort-adjusted load balancing (`estimate:` × `effort:`, weighted by
`ROTATION_WEIGHTS`) is kept but acts only as a **tiebreak** for a title with no
history. Strict alternation can therefore leave the weighted minutes somewhat
uneven — that's the intended trade: predictable turns beat a balanced ledger.

To **pin** a chore to one person, put an explicit assignee on its template; it
then never rotates. If someone is paused on the day their turn comes up, the
other covers and the turn passes normally next occurrence.

Example — kitchen cleaned M/W/F, deep-cleaned on the 1st of each month:
- Ticket `Clean the kitchen`: labels `weekly` `monday` `wednesday` `friday` `kitchen`
- Ticket `Deep clean the kitchen`: labels `monthly` `first` `skip` `kitchen`

> Power-user option: chores can also be hard-coded in the `RECURRING` array in
> `src/recurring.js`. Leave it empty to rely entirely on Linear.

### 8. (Optional) Enable the manual toolkit + extras
```
wrangler secret put CRON_KEY           # enables the on-demand endpoints
wrangler secret put DISCORD_MENTIONS   # Name:DiscordUserID,… for digest @-mentions
wrangler secret put ROTATION_MEMBERS   # Alex,Kristal — alternating assignment
npm run deploy
```
See **Manual toolkit** and **Configuration reference** below. Leave any of these
unset to disable that feature.

---

## Continuous deployment (draft)
`.github/workflows/deploy.yml` can deploy the Worker from GitHub via
`cloudflare/wrangler-action`. It's currently **manual-run only**
(`workflow_dispatch`) — primary deploys are still `npm run deploy`. To enable it:
add a `CLOUDFLARE_API_TOKEN` repo secret ("Edit Cloudflare Workers" token), then
run it from the Actions tab. Uncomment the `push:` trigger in the workflow to
auto-deploy on every push to `main`. It uploads code only — your Worker secrets
persist and aren't touched.

## Adjusting the schedule
The cron in `wrangler.toml` is in **UTC**. Change `crons` to hit your local
morning (the file has examples), then redeploy.

## Manual toolkit

> **Most of this is reachable from Discord as `/admin`** — `digest`, `recap`,
> `dashboard`, `cap`, `templates`, `botcheck`, `archive` (dry run unless you
> pass `confirm:true`), `cron`, `register`. Slash commands are Ed25519-verified
> and guild-gated, so there's no key to look up. Replies are ephemeral. The
> endpoints below remain the full surface, including the rarer surgical ones.

On-demand HTTP endpoints for intervening outside the schedule. All require
`?key=<CRON_KEY>` and return `404` without a valid key. Trigger from a browser or
`curl`, and watch `npx wrangler tail` to see the result.

| Endpoint | What it does |
|---|---|
| `GET /digest?key=…` | **Reposts today's chore list only** — no generation, sweep or archiving. Use this to resend the digest. |
| `GET /run-cron?key=…` | Runs the full daily cron now: generation + reconcile + overdue sweep, digest, cap check, auto-archive (+ the weekly recap if it's Monday). Heavier than `/digest` — it can sweep chores. |
| `GET /run-week?key=…` | Generates the horizon immediately, any day (bootstrap/test). Includes the overdue sweep. |
| `GET /archive?key=…` | Archives resolved chores (completed **and** canceled, both projects) older than `CHORE_RETENTION_DAYS`, to stay under Linear's free-plan cap. Add `&dry=1` to preview. |
| `GET /describe?key=…` | With `q=<title>`, what the engine parses for that template (cadence, on-miss, ownership, next dates). With **no `q`**, every template grouped by whether it survives being missed. |
| `GET /botcheck?key=…` | Diagnoses the bot token / due-channel config behind the digest. |
| `GET /delcomment?key=…&issue=…&id=…` | Deletes a bot-authored comment. |
| `GET /pin-dashboard?key=…` | Posts and pins the dashboard link in #recap. |
| `GET /register-commands?key=…` | (Re)registers the slash commands with Discord. **Run after changing `src/commands.js`.** |
| `GET /annotate?key=…` | Refreshes the "Schedule" comment on each Recurring template (cadence + next due dates). Also runs weekly (Sundays). |
| `GET /scoreboard?key=…` | Posts the per-person scoreboard immediately, any day. |
| `GET /stats?key=…&days=90` | Posts a long-term stats report (done / on-time / missed / completion %, per person, most-missed chores) from the D1 log over the window. |
| `GET /replace?key=…&issue=CHO-12` | Archives `CHO-12` and spawns a fresh copy (same title/labels/description, due today, assignee rotated to the other member). |
| `GET /done?key=…&match=bathroom` | Marks the soonest-due active chore whose title contains the text as **Done** (excludes templates). Powers voice/shortcut "I cleaned the bathroom". |
| `GET /cancel?key=…&match=bathroom` | Marks the soonest-due matching chore **Canceled** — clears it without counting as work done. Powers the widget's ✖. |
Description directives on a Recurring template include `window: N` — the chore may be completed
any time from its due date through N days after it, and the **end of that span is the deadline
everywhere** (digest, weekly recap, `chore_log` status, monthly review). One definition, in
`src/window.js`. `grace: N` is the older spelling of the same directive and still parses.

| `GET /insights?key=…[&dry=1&days=120]` | Monthly chore review: computed recommendations (wrong weekday, cadence too frequent, chronically missed, logging gaps, effort drift) posted to the stats channel. `&dry=1` returns the findings and the rendered body without posting. Runs automatically on the 1st. |
| `GET /channels?key=…` | Which configured webhook points at which Discord channel, plus what posts where. Never echoes the webhook URLs (they are secrets) — only the resolved channel. |
| `GET /webhooklog?key=…[&n=30]` | The last webhook arrivals and what became of each (accepted / bad-signature / stale / handler-threw). |
| `GET /webhookcheck?key=…` | Linear’s own view of the webhook registration. |
| `GET /refresh-digest?key=…` | Forces the in-place re-render of today’s digest message. |
| `GET /recent-done?key=…&days=21` | What the `needswork` autocomplete would offer, plus its in-Worker timing. That path runs inside Discord's 3s autocomplete budget and can't be exercised without signing an interaction. |
| `GET /` | Health check — returns `linear-discord-bridge ok`. |

`<CRON_KEY>` is the secret set via `wrangler secret put CRON_KEY`. **Never commit
the real value** — it guards every mutating endpoint above.

**Keyless** (read-only, non-sensitive — so the phone and calendar apps need no secret):

| Endpoint | Does |
|---|---|
| `GET /status?user=Alex` | JSON `{done, remaining, tasks, completed, streak}` for that person's chores due today/overdue. Omit `user` for the whole household. |
| `GET /widget?user=Alex` | Styled auto-refreshing page for "Add to Home Screen". |
| `GET /watchlist[?show=queued\|watching\|watched\|dropped]` | The watchlist page. Keyless to read; add `&key=` to get the action buttons. |
| `POST /watchlist/act?key=` | `{"id":"...","to":"watching\|watched\|dropped\|skip"}` — what the page's buttons call. |
| `GET /watch-sync?key=` | Pull new `#watchlist` posts now. Add `&backfill=1&limit=100` to import history. |
| `GET /watchlist.csv?key=[&kind=diary]` | Letterboxd-format CSV — the queue, or `kind=diary` for what has been watched, with dates. |
| `GET /watch-panel?key=` | (Re)post the sticky panel. `&remove=1` takes it down, `&drop=<id>` clears strays. |
| `GET /dashboard[?range=7\|30\|90\|365]` | Stats dashboard. Add `&user=<name>` for that person's private leisure panel — the shared link omits it entirely. |
| `GET /cal/alex.ics` · `/cal/kristal.ics` · `/cal/unassigned.ics` | Calendar subscription feeds. |

### Voice / "I just cleaned the X" (Siri Shortcuts, etc.)
The `/done` endpoint marks a chore done by name, so any trigger can drive it:

- **iPhone/Siri Shortcut:** a Shortcut that hits
  `GET /done?key=…&match=bathroom` — no third party involved.

Marking done also posts the usual completion embed to the activity channel and
re-renders today's digest in place, whichever surface it came from.

### Example calls

```
curl "https://<worker>/run-cron?key=YOUR_KEY"
curl "https://<worker>/run-week?key=YOUR_KEY"
curl "https://<worker>/scoreboard?key=YOUR_KEY"
curl "https://<worker>/replace?key=YOUR_KEY&issue=CHO-12"
```
(Use `curl.exe` in Windows PowerShell, or just paste the URL into a browser.)

## Creating issues & projects from Discord

**Issues — Linear's native Discord integration (no code).**
1. Linear → **Settings → Features → Integrations → Discord** → enable it (a
   workspace admin, once) and authorize your Discord server.
2. Each member links their account, then in any channel:
   - `/linear issue` — create an issue (team, title, assignee, …)
   - `/linear search` — find and link an issue
   - `/linear wrap` — post what you completed in the last 24h

This is inbound only (Discord → Linear); this Worker handles everything outbound.
Run both side by side.

**Projects — not supported by the native integration.** Linear's Discord
integration creates issues but not projects. Creating projects from Discord would
use the same custom slash-command mechanism as `/tasks` below — ask if you want
that command added.

## Watchlist

> Set `TMDB_API_KEY` (free, from themoviedb.org) so IMDb links resolve to real
> titles. Without it, titles come from Wikidata, which has gaps, and anything it
> does not know falls back to the raw IMDb id.

A standalone FIFO queue of films and shows — **nothing to do with chores**: not
in the digest, not in the chore widget, not in the weekly balance, no Linear
issue involved.

| Command | What it does |
|---|---|
| **post in `#watchlist`** | Queued automatically — a link, a typed title, or several of either. Nothing to click. |
| **right-click a message → Apps → Add to watchlist** | For a link posted in some *other* channel. |
| `/watch` | The queue, oldest first, with buttons on the top item: ▶️ watching · ✅ watched · ⏭️ not tonight · ✖️ drop. |
| `/watch add title: [url:] [kind:]` | Add by name. A link pasted into `title:` is used as the link. |
| `/watch next` | Just the top item. |
| `/watch random` | A random pick, for when the top of the queue is not it. |
| `/watch list show:` | The watched / dropped / in-progress lists. |

Page at `/watchlist`. Titles are fetched from the page when you give only a
link; duplicates are reported rather than queued. **"Not tonight" moves the
queue position but not `added_at`**, so the list keeps showing how long
something has really been waiting. Full detail in
[FEATURES.md → Watchlist](FEATURES.md#-watchlist-standalone).

Nothing is posted into the channel: Discord has no sticky-to-bottom and no
composer button, so the ways in are `/watch`, the right-click menu, and the page.
`/watch` shows the queue with a **picker** — choosing an item opens its card,
where each button names what it acts on. All replies suppress link previews.

> Needs Discord's **Message Content** privileged intent (Bot → Privileged
> Gateway Intents). Without it Discord returns messages with empty `content` and
> the poll finds nothing — `/watch sync` reports that case explicitly.

## Discord slash commands

This Worker serves a Discord **interactions endpoint** (`POST /interactions`,
Ed25519-verified) for custom slash commands.

> **The live reference is `/chores help` in Discord**, and the full writeup is in
> [FEATURES.md](FEATURES.md#discord-slash-commands). The summary below is grouped
> rather than exhaustive, so it can't silently drift as subcommands are added —
> `src/commands.js` is the source of truth.

**View** — `/tasks [user]` (ephemeral), `/project <name>`, `/unassigned`.

**`/chores <subcommand>`** — the day-to-day interface:

| Group | Subcommands |
|---|---|
| Day-to-day | `done` · `claim` · `unclaim` · `cancel` · `needswork` · `skip` · `add` |
| Pause / resume | `pause` (`everyone:` / `user:` / `chore:`) · `resume` · `pauses` |
| Scheduling | `sync` (generate now) · `reshuffle` (re-rotate upcoming chores) · `calendar` |
| Tuning | `weight` (per-person load) · `templates` (what the engine parses) · `help` |
| Reporting | `insights` (post the chore review) · `archive` · `admin` (the keyed endpoints) |
| Private | `leisure` — logs whether the day's chores were done before your own time. Ephemeral; one entry per day, first start counts. |

Autocomplete suggests real chores and people. Ownership is matched by Linear
**user id**, never name strings.

**One-time setup:**
1. Create an app at the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**.
2. **General Information** → copy the **Public Key** → `wrangler secret put DISCORD_PUBLIC_KEY`. Copy the **Application ID** (used below).
3. **Bot** → Add Bot → copy the **Bot Token** (used below).
4. `npm run deploy` so the endpoint is live with the public key set.
5. Back in **General Information**, set **Interactions Endpoint URL** to
   `https://<your-worker>/interactions` and save — Discord sends a signed PING the
   Worker must answer (it will, once `DISCORD_PUBLIC_KEY` is set).
6. Authorize the app in your server (scope `applications.commands`):
   `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=applications.commands`
7. Register the commands (guild commands appear instantly). Easiest is the
   endpoint — it uses the bot token already in Cloudflare and auto-detects the
   guild, so no local env vars:
   ```
   curl "https://<your-worker>/register-commands?key=<CRON_KEY>"
   ```
   Local fallback if you'd rather not use the endpoint:
   ```
   $env:DISCORD_APP_ID="..."; $env:DISCORD_BOT_TOKEN="..."; $env:DISCORD_GUILD_ID="..."
   node scripts/register-commands.js
   ```
   (Get the server ID via Discord Developer Mode → right-click server → Copy Server ID.)

Then type `/tasks` in any channel the app can see.

> ⚠️ **Re-register after every change to `src/commands.js`** — deploying alone
> doesn't update what Discord shows. New subcommands simply won't appear.

## iPhone glance widget
iOS won't let third-party content sit in the status bar, but a **Lock Screen
widget** (next to the clock) gets you the same at-a-glance check. Using the free
**Scriptable** app: paste `scriptable-chores-widget.js`, set `KEY`/`USER`, then
add it as a Lock Screen (inline/circular) or Home Screen widget. It shows ✅ when
today's chores are done and ❗ with a count when some are still due (via
`/status`). iOS refreshes Lock Screen widgets periodically, so it's near-real-time.

## Configuration reference
Non-secret vars live in `wrangler.toml`; everything sensitive is a Wrangler
secret (`wrangler secret put NAME`). Local dev reads `.dev.vars` (see
`.dev.vars.example`).

**Secrets**
| Name | Required | Purpose |
|---|---|---|
| `LINEAR_WEBHOOK_SECRET` | yes | Verifies inbound Linear webhooks (Linear's signing secret). |
| `LINEAR_API_KEY` | yes | Linear personal API key for queries/mutations. |
| `DISCORD_WEBHOOK_<TEAMKEY>` | yes | Per-team activity channel, e.g. `DISCORD_WEBHOOK_CHO`. |
| `DISCORD_WEBHOOK_DEFAULT` | yes | Fallback channel for unmapped teams. |
| `DISCORD_WEBHOOK_DUE` | yes | Daily digest channel. |
| `DISCORD_WEBHOOK_ADMIN` | rec. | Cap warnings / bot log. |
| `DISCORD_WEBHOOK_STATS` | opt. | Weekly scoreboard (falls back to DUE → DEFAULT). |
| `DISCORD_BOT_TOKEN` | rec. | Bot-posted digest with the actions dropdown; also `/register-commands`, `/pin-dashboard`. |
| `DISCORD_MENTIONS` | opt. | `Name:DiscordUserID,…` so the digest @-mentions owners. |
| `ROTATION_MEMBERS` | opt. | `Alex,Kristal` — alternating auto-assignment. |
| `CRON_KEY` | opt. | Enables the manual toolkit endpoints. |

**Vars (`wrangler.toml`)**
| Name | Default | Purpose |
|---|---|---|
| `DUE_LOOKAHEAD_DAYS` | `0` | Days ahead the digest includes; `0` = today + overdue. |
| `CAP_WARN_AT` | `220` | Active-issue count that triggers the cap warning. |
| `RECURRING_PROJECT` | `Recurring` | Project holding recurring templates. |
| `CHORES_TEAM` | `CHO` | Team key used for the scoreboard. |
| `CHORES_PROJECT` | `House Chores` | Project spawned chores are created in / tracked under. |

## Analytics (D1)
Linear's free plan has no Insights, so long-term tracking lives in a **Cloudflare
D1** database (`chore-stats`, bound as `DB`). Each Monday the recap snapshots the
last 30 days of chore outcomes into the `chore_log` table (upsert by issue id, so
late completions update in place). Query it any time with `/stats?key=…&days=N`,
which posts a report (done / on-time / missed / completion %, per-person split,
most-missed chores). It's well within D1's free tier (5 GB, 100k writes/day).

## Project structure
| File | Responsibility |
|---|---|
| `src/index.js` | Worker entry: webhook handler, cron jobs, toolkit endpoints. |
| `src/config.js` | The project/team names and defaults everything else keys off. |
| `src/verify.js` | HMAC-SHA256 verification of Linear webhook signatures. |
| `src/linear.js` | Linear GraphQL client + all queries/mutations. |
| `src/discord.js` | Builds Discord embeds/messages and posts them. |
| `src/interactions.js` | Slash commands and component (dropdown) handling. |
| `src/commands.js` | Slash-command definitions registered with Discord. |
| `src/recurring.js` | Recurring-chore engine: label parsing, cadence, rotation, sweep. |
| `src/streak.js` | The one streak definition, shared by widget, recap and dashboard. |
| `src/window.js` | The one definition of a completion window and of "late", shared by the digest, recap, `chore_log` status and monthly review. |
| `src/stats.js` | Weekly recap computation. |
| `src/marks.js` | Derived warning marks (slipped repeatedly / detail missed). |
| `src/weights.js` | Effort weighting used as the rotation tiebreak. |
| `src/pauses.js` | D1-backed pause/hold windows. |
| `src/leisure.js` | One person's private habit log (deliberately not a household metric). |
| `src/calendar.js` | `.ics` subscription feeds. |
| `src/db.js` | D1 analytics: snapshot, dashboard and `/stats` queries. |
| `src/widgetpage.js` | The phone widget page (one big template literal — see CLAUDE.md). |
| `src/dashboardpage.js` | The stats dashboard page. |
| `src/watchlist.js` | The watchlist: D1 table, dedup, FIFO ordering, rendering. Standalone. |
| `src/watchpage.js` | The watchlist page. Its own file — not part of the chore widget. |
| `src/insights.js` | Monthly review rules — pure, all numbers computed here. |
| `src/insightspost.js` | Renders the monthly post; optional Claude wording. |
| `test/` | Unit suite — `npm test`. |
| `wrangler.toml` | Worker config, cron schedule, non-secret vars. |
| `CLAUDE.md` | Non-obvious operational knowledge and the traps worth knowing. |
| `SETUP.md` | First-time setup checklist. |

## Testing
- **`npm test`** — the unit suite (Node's built-in runner; nothing to install).
  Covers the pure logic: the streak definition, the cadence engine and
  `weekdays-only`, the weekly recap, the digest/all-clear builders, and a render
  of the widget page whose emitted script is compiled to catch the
  template-literal breakage that has shipped three times. `test/parity.test.mjs`
  is a structural guard: it fails if a new scheduling directive bypasses the
  shared `scheduleFromConfig` builder. `test/modules.test.mjs` imports every
  module, which catches a missing import that `node --check` passes.
  One test is skipped deliberately, with its reason in the skip message.
- `npm run tail` — live-stream Worker logs while you create/update an issue.
  Request logs are also retained (`[observability]` in `wrangler.toml`), so a
  failure from yesterday can still be read.
- `curl https://<your-worker-url>/` — health check, returns `ok`.
- Trigger the cron locally: `npm run cron:test`, then visit the printed
  `/__scheduled` URL (wrangler prints exact instructions).

## Cost
| Piece | Cost |
|---|---|
| Cloudflare Worker (100k req/day + cron) | Free |
| Linear free plan (API + webhooks) | Free |
| Discord webhooks | Free |

Not free, and deliberately avoided here: Linear's native recurring issues (paid)
and Zapier/Make beyond their small free quotas.
