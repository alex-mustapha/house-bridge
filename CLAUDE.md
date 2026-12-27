# house-bridge — project context for Claude

Cloudflare Worker that bridges **Linear** (chore definitions) and **Discord** (day-to-day control)
for a two-person household chore system (Alex + Kristal).

- Repo: `github.com/alex-mustapha/house-bridge`
- Local: `E:\projects\linear-discord-bridge`
- Live: `https://linear-discord-bridge.muffinfactory.workers.dev`
- See `README.md`, `FEATURES.md`, `SETUP.md` for the full picture. This file captures the
  non-obvious operational knowledge that isn't in those.

## Interaction model (design intent — honor this)
Two control surfaces, deliberately split:
- **Linear templates** (the Recurring project) define **permanent, repeating** chores via
  labels/directives: cadence, weekday, month, day-of-month, `start:`/`end:`, `count:`,
  `estimate:`, `effort:`, `window:`, `days:`, `silent`, `paused`, `both`, `opposite:`,
  `same:`, `assign:`, `every: Nd|Nw|Nm`. The complete set is one regex,
  `DESC_DIRECTIVE_RE` in recurring.js — if a directive is not in it, it does not
  exist AND is not stripped from the spawned copy, so it ships as body text.
- **`/chores` Discord slash command** is for **one-off / transient** changes:
  `pause`/`resume` (scoped), `done`, `claim`, `unclaim`, `cancel`, `needswork`, `skip`,
  `add`, `pauses`, `weight`, `calendar`, `sync`, `reshuffle`, `templates`, `insights`,
  `archive`, `admin`, `help`. Discord is the user's preferred primary interface for
  everything except templating.

**New one-off scheduling features → add as `/chores` subcommands, NOT new endpoints/labels.**

Pause semantics:
- `/chores pause chore:<name>` toggles the **`paused` label** on the matching Recurring
  template(s) — source of truth for taking a chore off-radar. Adds a dated audit comment AND
  retracts already-generated future copies (reconcile).
- `/chores pause user:<name>` and `/chores pause everyone:true` are **D1 holds** with date
  windows (open-ended = until resume). **Guardrail:** no `user:` and no `everyone:true` →
  refuse (a global pause archives the whole window; never do it by accident).
- **User pause = "other person covers": reassign in place** (`coverUserPause`), NOT
  delete/recreate. Global pause archives the window + spawns Vacation Prep. Resume rebalances.
- Monthly-or-rarer chores skipped during a global pause get a **catch-up** make-up on resume /
  auto-expiry (`createCatchups`, `processExpiredPauses`).
- Holds are **soft-cleared** (status + cleared_at) so history is queryable via `/chores pauses`.

Shared helpers — use them, don't re-derive:
- **`config.js`** holds `choresProject` / `adhocProject` / `recurringProject` / `choresTeam` /
  `choreProjects`. Those four defaults were spelled out inline 61 times across four files; there is
  a test that fails if one creeps back in.
- **`scheduleFromConfig(config, descCfg)`** (recurring.js) is the ONLY place a chore's scheduling
  shape is built. It previously existed as three parallel copies — `buildDefs` (generation),
  `summarizeTemplate` (`/describe`) and `annotateTemplates` (the schedule comment) — and they
  drifted twice in two days: `weekdays-only` reached two of three, `paused` reached two of three.
- **`streak.js`** is the only streak definition. **`window.js`** is the only definition of a
  completion window, of "late", and of the phrase each surface prints for it (`relativeDue` /
  `relLabel`) and the order they are listed in (`urgencyKey`). Snooze no longer exists in any
  form — see the `snoozed` label below, which is a different thing.
- `ROTATION_MEMBERS` lives outside the repo and every consumer is `if (env.ROTATION_MEMBERS)`, so
  losing it would silently stop rotation rather than erroring. `runWeek` now logs a loud error when
  it's absent.

Assignment (rotation-first — changed Aug 2026):
- **Per-title alternation is the primary rule**: whoever did a chore last doesn't get it next
  occurrence. Effort/weight load balancing survives but is a **tiebreak only**, used when a title
  has no history. Don't "fix" the resulting uneven weighted minutes — that's intended.
- The last-owner map (`liveLast`) is seeded from the **latest due date** among materialized copies
  (falling back to creation-order history) and **updated as the plan is assigned**. That last part
  matters: reading a pre-run snapshot for every day of a bulk fill was the original bug — the same
  person got a chore for weeks straight.
- **Sweep debt:** when the (daily) sweep archives a past-due `replace` chore, the next instance is
  forced back to whoever let it slip (`sweptOwner` → `debtTarget` in `runWeek`), overriding the
  rotation turn for that one occurrence. Without it, missing a chore rotated it away from you and
  onto the other person. Two paths matter — the next instance may be created by that same run
  (handled in the assignment loop) or already materialized (reassigned after the archives), and
  with a 14-day horizon it's usually the latter, so don't drop that branch.
- Pin a chore to one person with an explicit **assignee on the template**; there's no `sticky`
  directive and we don't want one. To pin only *some* weekdays, use
  **`assign: monday=Kristal, friday=Alex`** — unlisted weekdays still rotate.
- **Pinning is decided across ALL templates sharing a title**, not the one a `byTitle` map
  happens to keep. A per-weekday split can also be expressed as several same-title templates,
  and `reshuffleWindow`/`rebalanceWindow` would otherwise reassign hand-managed chores depending
  on map ordering. Keep using `pinnedTitles` (assignee || opposite || assignDays) for that check.

Leisure log (private to one person):
- `/chores leisure` is Alex's personal habit tracker, deliberately **not** a household metric.
  Keep it that way: the slash reply is EPHEMERAL, and the dashboard panel renders only when
  `/dashboard?user=<name>` is passed. The shared pinned link has no `user`, and the rendered
  shared page must contain **no trace** of it (the whole script block is omitted, not just
  hidden) — there's a render test for this in the scratchpad approach: grep the shared HTML for
  "leisure" and expect zero hits.
- "Clear" = today's chores done. Older past-due items are counted separately on purpose, so a
  months-old ad-hoc can't make a clear slate unreachable forever.
- `leisure_log.source` is open ("self" now) so a presence/console writer can fill the same table
  later without a schema or dashboard change. Discord presence would cover PC/Xbox/PlayStation
  but not Switch, and needs an always-on process a Worker can't hold.

Done vs cancelled:
- A chore can be resolved two ways: **done** (work happened) or **canceled** (decided not to).
  Surfaces: the digest's second "Not doing it…" dropdown, the widget's ✖, and `/chores cancel`.
- `statusOf` (now a thin wrapper over `choreOutcome` in `src/window.js`) returns `canceled` as
  its own outcome. It is **excluded from the completion ratio** (neither credit nor failure) but
  counted and displayed, so a rising cancel count can't pass for a rising completion rate. Don't
  fold it into done or missed.
- **`missed` has no Linear state behind it.** The Chores team offers
  `Backlog · Todo · In Progress · Done · Canceled · Duplicate` and nothing else, so `missed` is
  inferred from absence: no completion, not cancelled, window closed. A swept chore is archived
  with its state left alone (`issueArchive` only — `src/linear.js:967`), so it reads as missed by
  the same inference. Worth knowing before you trust "missed" to mean anyone decided anything.
- `fetchChoreHistory` must keep selecting `state { type }` and must NOT filter out canceled —
  it used to, which would have made cancelled work vanish from stats entirely.
- The digest has TWO select rows now (`actions-menu`, `cancel-menu`). Resolving a chore prunes it
  from both, keyed by issue id — not by option value, since one issue appears in both rows.

Widget page (`src/widgetpage.js`):
- The whole page is a **JS template literal**, so any backslash meant for the browser must be
  written **doubled**. A single `\s` or `\n` is consumed when the page is built, and the served
  regex ends up unterminated — that's a SyntaxError in the only inline script, so the entire
  page renders blank. It fails silently: the endpoint still returns 200 with full-looking HTML.
  Applies to comments as well as code.
- Verify by rendering and PARSING the output, not by eyeballing the source:
  extract `<script>` from `renderWidgetPage(...)` and run `node --check` on it. A syntax check of
  `widgetpage.js` itself passes regardless, since the broken code is inside a string.

`weekdays-only` (template label, monthly family):
- Moves a weekend landing to the nearest weekday — **Sat back to Fri, Sun forward to Mon** — and
  **never crosses out of the month**, because `isDueToday` is asked about one day at a time, so a
  date pushed into the next month silently skips that cycle. `first` on a Saturday therefore goes
  forward and `last` on a Sunday goes back.
- Applies to **monthly / bimonthly / semi-annually / annually** only — it works by adjusting
  `targetDayOfMonth`, which is the only thing `onTargetDay` consults. `semi-monthly` computes its
  own days and the weekly family is already pinned by weekday labels.
- Added for the investment chores (`middle` = the 15th, which lands on a weekend ~2 months in 7):
  trades need a day the market is open. Accepted spellings: `weekdays-only`, `weekdaysonly`,
  `weekday`, `businessday`.

**Scheduling fields live in TWO parallel construction sites.** `buildDefs` (what actually
generates) and `summarizeTemplate` (what `/describe` reports) each build their own chore object
from the same `parseLabelConfig` output. Add a field to one and not the other and generation is
right while the diagnostic lies — `weekdays-only` shipped exactly that way for one deploy:
`/describe` kept reporting plain 15ths, including a Sunday, while generation was already correct.
When adding any scheduling directive, grep for the field name and expect **two** assignment sites
plus the `describeBase` summary text.

Markers that protect manual intent (labels on the generated chore, not the template):
- **`snoozed`** — set by the WEBHOOK when a due date is changed by hand in Linear. (It outlived
  the snooze feature, which was removed entirely; the label was never really about snoozing.) Such
  a chore sits on a date its template never generates, which is indistinguishable from a stale copy
  left by a schedule change, so the reconcile pass would archive it. Generation runs DAILY, so
  without this a date you drag yourself is destroyed within 24h. Reconcile skips anything
  carrying it.
- **`claimed`** — set by every claim path (digest dropdown, `/chores claim`, widget `/claim`).
  Exempts the chore from automatic rebalancing, notably the `opposite:` re-split: taking on both
  halves of a pair is a legitimate choice and must stick.
- **`same: <title>`** is the mirror of `opposite:`: assign WHOEVER owns that chore on the same day,
  for a follow-on chore that should travel with the first rather than away from it (Put away
  laundry follows Laundry). Like `opposite:` it is re-checked every run (`rematchedPairs`), because
  a claim, take-over, pause cover or a hand edit in Linear otherwise splits the pair with nothing
  to notice. Only the `same:` side moves; a deliberate `claimed` label on either side wins.
- Both pairing directives must be excluded from the MAIN rotation pass, not just handled after it.
  Assigning a paired chore twice would call `bump()` and `setLast()` twice and corrupt the load and
  last-owner bookkeeping for every chore that follows. They also count as **pinned**, so
  `reshuffleWindow` / `rebalanceWindow` leave them alone, and they are exempt from sweep debt —
  rotation has no turn to hand away for a chore whose owner comes from elsewhere.
- Neither belongs in `scheduleFromConfig`: they decide WHO, not WHEN. There is a test for that.
- `opposite:` is re-checked on every run, not just at generation — the pairing is decided once at
  creation and anything moving either side afterwards used to break it silently.

`both` label (on an UNASSIGNED chore) — "this is for both of us":
- Linear has a single `assignee`, so "both" cannot live in that field. The digest lists a
  `both`-labelled unassigned chore under EVERY member and @-mentions both, instead of putting it in
  the Unassigned block, which reads as *nobody's*.
- **Why not assign the bot user instead** (it was considered): nothing excludes the bot from
  anything, so `muffin` would become a real third household member in the recap's per-person
  scores, its streaks, the insights' effort split and load-drift rule, and four places in `db.js`
  — each needing a special case. Meanwhile `stats.js` already counts UNASSIGNED work toward the
  household rather than to a person, which is exactly right for a chore neither of us owns alone.
  The label therefore costs nothing outside `buildDigestMessage`.
- **Only while unassigned.** Claiming one is a deliberate "I will handle this", so once it has an
  owner it renders for that person alone and the label is ignored (not stale-checked).
- Member names come from **`rotationMemberNames(env)`**, not from splitting `ROTATION_MEMBERS`.
  That var accepts names, displayNames OR emails, and the digest groups by `assignee.name` — a
  list of emails would silently never match, which is exactly how the first attempt failed. Both
  sides now come from Linear's `name` field. With it unresolvable the chore falls back to
  Unassigned rather than vanishing.
- `/digest?dry=1` reports the resolved `members`, because an empty list silently disables the
  feature and renders an identical-looking digest.

`window: N` (template description directive; `grace: N` is the older spelling and still parses):
- The chore may be completed any time **from its due date through N days after it**, so
  `window: 2` gives three usable days and day 4 is past due. The **end of that span is the
  deadline, everywhere**.
- **There is exactly one definition of this, in `src/window.js`.** `db.js` (what gets written to
  `chore_log.status`), `stats.js` (the weekly recap), `insights.js` (the monthly review) and
  `discord.js` (the daily digest) all go through it. Do not add a fifth.
- **The old name was the bug.** `grace:` read as "forgiveness for being late", so every surface
  except the digest kept measuring from the due date and filed in-window completions as *late*. On
  2026-12-05 that was **82 of 146** stored `late` outcomes; Laundry showed 20% on time when it was
  really ~93%, and the insights kept flagging it. Earlier revisions of this very section instructed
  "don't be tempted to make grace rewrite the stats" — that instruction was wrong.
- **The countdown runs from the window's first day**, including the due date itself: `5 days left`
  → `2 days left` → *due today* → `1 day late` → `4 days late`. One continuous readout. It used to
  start a day late, so the digest said "Due today" on Wednesday and "3 days left" on Thursday,
  contradicting itself.
- **The last day renders plain, not as `1 day left`.** That day IS the deadline, and the plain form
  is the one that reads as one. `⏳` is reserved for days with slack after them. A separate "in
  window" section was considered and rejected: it costs a header and re-creates the callout the
  feature exists to avoid.
- Lateness is clamped at 1, so a chore that has just exhausted its window is never "0 days late".
  A chore with no window is unaffected — its due date IS its deadline.
- The digest renders GENERATED chores and `stripDescription` keeps directives out of the spawned
  copy, so windows are looked up from the template at render time via `windowByTitle(env)` — same
  approach as `frequentChoreTitles`. On failure it returns an empty map: noisier, never wrong.
- **The recap excludes a still-open window rather than scoring it.** `computeStats` judges as of
  *today*, not as of the end of the recap week, and skips any chore whose window is still running.
  Without that, giving a chore a window would manufacture a false miss every time the week boundary
  landed mid-window. A chore with no window is unaffected: its window closed on its due date.
- **The sweep honours it too**, as `max(SWEEP_GRACE_DAYS, ownWindow + 1)`. A template's window can
  only EXTEND the archive window, never shorten it — archiving a chore the digest is still
  presenting as "not yet late" would be two surfaces contradicting each other. The `+1` is because
  the digest counts through day N inclusive while the sweep fires AT its threshold.

`toPeriodEnd`: chores that run more than once a week
- Cook Dinner and Clean the Kitchen are Mon/Wed/Fri; Brush Nero is Sun/Tue/Thu. The gap between
  occurrences is 2 days, so **a fixed window can never exceed 1** and every day-shift reads as
  lateness. Clean bathrooms, once a week, can have 6.
- `windowByTitle` therefore sets `toPeriodEnd` on any chore with more than one weekday, which
  stretches its window to the **end of that week** (weeks end Sunday, matching the `anyday`
  convention in `recurring.js` — a weekly chore with no weekday label is due Sunday, "once, due
  end of week"). A Thursday dinner satisfies Wednesday's slot, because the week still got its
  three dinners. **A week that ends short still records a miss.**
- `toPeriodEnd` only ever EXTENDS: a Sunday occurrence has 0 days left in its week, so an explicit
  `window: 5` is kept. Adding weekdays to a chore must not silently revoke its window.
- `judgedAtPeriodEnd` is shared by `windowByTitle` and the sweep deliberately. They must agree:
  if the digest keeps a chore visible until Sunday and the sweep archives it on day 2, the two
  surfaces contradict each other on screen.

Digest: a finished person must NOT disappear
- Completing everything used to remove that person's heading from the digest entirely, because
  `fetchDueIssues` excludes resolved work. A missing section reads as "their chores never
  generated" — which is alarming — rather than "they are done". `buildDigestMessage` now takes
  `opts.resolved` and keeps the heading with a **✅ All done** line.
- "On today's board" means **due today, or overdue and cleared today** (`clearedTodayMap`). A chore
  due last Tuesday and finished last Tuesday is history, not progress, and must not inflate the
  count. Cancellations are dated by `canceledAt`, since they never get a `completedAt`.
- The resolved lookup is wrapped in a `.catch` that returns `[]`, so a failure renders an
  IDENTICAL digest. `/digest?dry=1` reports `resolvedCount` and `clearedToday` for exactly that
  reason — without them there is no way to tell "nobody finished anything" from "the query broke".
- When BOTH people finish everything the digest goes `empty` and the all-clear banner replaces the
  whole thing, so the per-person done sections only appear when someone else still has work.
- A partially-done person deliberately shows their remaining items and NO done banner. Half done
  is not done.

Weekly recap:
- Covers the **finished week ending yesterday**, not a window including today — every day is
  final, so "not completed" unambiguously means missed. It stays **weekly**, unconditionally —
  not "only when something changed".
- `fetchChoreHistory` must keep **`includeArchived: true`**. The Monday cron sweeps last week's
  unfinished chores (step 1) *before* the recap posts (step 4); excluding archived meant the
  recap couldn't see the misses that had just been swept and under-reported badly.
- **Leads with on-time %, not completion %.** Completion sat near the same value every week
  (missed weekly chores get swept, rarer ones stay open), so the headline number never moved.
  Don't promote completion % back to the headline.
- `computeStats` must branch on `state.type === "canceled"` **before** the `completedAt` check.
  A cancelled chore has no `completedAt`, so it used to fall through and be tallied as *missed* —
  deflating the ratio and listing deliberately-cancelled chores under "what slipped".
- Lateness carries **magnitude** (avg days late + worst offender by name); "5 late" hid the
  difference between one day and eighteen.
- The per-person block **collapses to one line** when the two are within 10 points, and a week
  with nothing scoreable reads as a quiet week (purple) rather than a red-band disaster.
- **Never put leisure data in the recap** — it's one person's private tracker.

Streaks — ONE definition, in `src/streak.js`:
- There used to be three independent implementations (widget `computeStreak`, recap `streakFor`,
  dashboard `queryDashboard`) and they reported **three different numbers for the same person on
  the same day** (0 / 0 / 5). They disagreed on the window (60/30/41 days), on whether today
  counted, and — the one that actually caused it — on whether a **cancelled** chore breaks a run.
  All three now call `choreStreak`. **Don't re-fork it.**
- The definition: a day counts when you had chores due and **resolved all of them — done OR
  cancelled**. Cancelling is a legitimate outcome (`statusOf` already keeps it out of the
  completion ratio), so it must not break a run either. Chore-free days are **bridged**. **Today
  is excluded** — a streak is a record of finished days.
- Sharing the definition is **not sufficient**: the data feeding it must match too.
  `fetchAssignedDueInWindow` (streak-only) had a `neq: "canceled"` query filter and no
  `includeArchived`, so cancelled and swept rows never reached the helper and whole days looked
  chore-free. Both removed. If a surface's number drifts again, suspect its **query** first.
- Wording is shared on purpose: **"N clear days"** plus `STREAK_FOOTNOTE`. "N-day streak"
  overclaimed calendar days; "N chore-days clear" was jargon.
- The **leisure** streak (`db.js` `queryLeisure`) is a deliberately separate metric — consecutive
  *logged* days that started clear. Don't fold it into `choreStreak`.
- `/status` responses can be **edge-cached**; cache-bust before concluding a number is wrong.

Missed chores:
- **The default is cadence-derived (`defaultOnMiss`), not a constant.** Only weekly-or-more-
  frequent chores (`daily`, `weekly`, `every: N` ≤ 7d) default to `replace` and get swept;
  everything rarer defaults to **`skip`** and is left standing as overdue until completed.
  Changed 2026-09-08 — the old blanket `"replace"` default meant a missed annual chore was
  archived unfinished and didn't return for a year. Don't reintroduce a hardcoded default:
  `buildDefs` and the sweep both call `defaultOnMiss`.
- An explicit `skip`/`replace`/`always` label overrides the default. `/describe` reports
  `onMissSource` so you can tell which applied.
- **Archiving ≠ completing** — a swept chore vanishes unfinished. `/chores sync` and every other
  non-cron `runWeek` caller passes `skipCleanup: true`, so only the cron and `/run-week` sweep.
- **`runWeek` runs DAILY** (changed 2026-09-08), not Mondays only. That's safe *only* because the
  sweep now has an explicit **`SWEEP_GRACE_DAYS`** (default 7) threshold — the old
  `dueDate < today` test relied on running weekly to give any grace at all, and running that
  daily would archive everything one day late. Never reintroduce a daily sweep without the grace
  check. The threshold also fixed the old weekday asymmetry (Sunday chores got ~1 day, Monday
  chores 7); now every chore gets the same window.
- Chores with **no matching template** (ad-hoc/one-off) are never swept and never pruned — they
  linger indefinitely.
- The digest's **⏰ Past due** section is the pressure valve: chores may slip, but slipping must
  stay visible daily rather than being discovered by absence.

Long horizon + reconciliation:
- Generation materializes `GEN_HORIZON_DAYS` (14) ahead, capped at `GEN_MAX_CREATES` (40) per
  run (subrequest limit); dedup makes it a one-time fill. So changes must reconcile the existing
  window, not wait for next week: template edits (webhook → `runWeek`), `paused` label
  add/remove, and `/chores weight` (`rebalanceWindow`) all update materialized chores in place.
  Reconcile only touches future, not-yet-started chores. **Deleted-template orphans are NOT
  pruned** (deprioritized).
- Dates in `/chores pause` etc. are strict `YYYY-MM-DD` (a typo like `2026-07014` is rejected).

Discord interaction deadlines (three different budgets — don't conflate them):
- **Slash commands (type 2): 3s to ack, 15min to answer.** Use `deferAndRun` (returns type 5
  immediately, does the work in `waitUntil`, then PATCHes `messages/@original`). Anything doing
  Linear round-trips must go through it.
- **Component clicks (type 3): same 3s.** Handled by acking with type 6 and rewriting the message
  from the background pass.
- **Autocomplete (type 4): 3s, and it CANNOT BE DEFERRED** — there is no type-5 equivalent, so
  whatever the handler does must finish inside the budget. It also fires **once per keystroke**.
  Treat every autocomplete branch as a hard latency budget: at most one small Linear query,
  memoised. The `needswork` branch used to do two uncached sequential queries per keystroke (one
  of them 250 nodes with `includeArchived`) and timed out in real use; it now uses
  `fetchRecentCompleted` behind a 20s memo (`recentCompletedTitles`), measured ~100-230ms.
- A timeout here does **not** mean the work didn't happen. Twice now the Linear/D1 write landed and
  only the acknowledgement was lost — check `chore_detail_log` / Linear before assuming failure.
- `getTeamId` is **cached per isolate** (`teamIdCache`). It used to re-query on every call.

Linear query pagination:
- **`first: 250` is not "all".** For this team 250 issues only reaches back ~66 days, so
  `fetchChoreHistory`'s 120-day callers were silently getting ~66 days. Linear can't `orderBy`
  issues by `completedAt`, so there's no safe way to choose which 250 — `fetchChoreHistory` now
  pages through with a cursor (`maxPages` default 5, warns if it hits the bound). Any new
  bulk query needs the same treatment.
- Truncation here is silent and plausible-looking: it understated `marks.js` slip streaks and could
  make a "who last completed this" lookup return nothing for an infrequent chore.

Diagnostics:
- **`[observability]` is on** (`wrangler.toml`), so request logs are retained and queryable. Before
  that, `wrangler tail` was live-only and a failure from the previous day had to be reconstructed
  from D1.
- **`/recent-done?key=`** shows exactly what the `needswork` picker would offer plus its in-Worker
  timing — that path can't otherwise be exercised without signing a Discord interaction.

Monthly review (`src/insights.js` + `src/insightspost.js`):
- **Every number and every recommendation is computed**, in `analyze`, which is pure. The model in
  `insightspost.js` is handed finished findings and asked to reword them; it is never given raw
  data to draw conclusions from and is never the source of a figure. A monthly post with
  confident, slightly-wrong numbers is worse than no post — you stop trusting it after the first
  one you catch. Don't "simplify" this by passing the model the log.
- No `ANTHROPIC_API_KEY` → `renderPlain` goes out instead. The feature degrades to less pretty,
  never to silently missing.
- **Rules need a rate, not just a count.** The first version fired on `missed >= 3` and reported
  "missed 3 of 38 (8%)" as a problem, burying the findings that mattered. Every rule carries a
  minimum sample size too; advice off three data points is a guess in a recommendation's clothing.
- **One finding per chore** (`PRIORITY` + dedupe). Several rules fire on the same title and they
  are not equally useful: "move it to Sunday" beats "it gets missed a lot", and for one chore the
  missed and unlogged rules gave outright contradictory advice. `load-drift` is keyed by PERSON and
  is exempt from the dedupe.
- The `possibly-unlogged` vs `chronically-missed` split is deliberate: punctual-when-recorded but
  often absent means the work happened and nobody ticked it; late-when-recorded means a real
  problem. Don't collapse them.
- **Findings are GROUPED by category when rendered.** The problem and the fix belong to the
  category, not to each chore: stating them per line meant the same two sentences three times
  over, burying the only part that differed. Each finding carries a terse `detail` (facts only)
  alongside its standalone `recommendation`; `renderPlain` prints the category advice once then the
  details, and the prose layer is handed the pre-grouped shape so it cannot invent a category.
- **`days <= 0` means ALL TIME**, and it has to survive two layers of `||`. Both
  `postInsights` (`days || default`) and the endpoint (`parseInt(...) || undefined`) swallowed the
  0 back into the rolling window. It was invisible in testing because the 120-day default happens
  to cover almost the whole log — the reported window just said "120 days" instead of "all time".
  `/admin insights` defaults to all time; the monthly cron keeps the rolling window.
- It is gated inside the DAILY cron on `dom === 1`, not given its own trigger — a trigger of its
  own would have run generation, the digest and the sweep twice over every month.
- The scheduled handler dispatches on the cron string: `LEISURE_CRON` (02:00 UTC) does the leisure
  backstop and returns. Everything else is a candidate for the full daily job, but TWO triggers
  fire for it (12:00 and 13:00 UTC) and the handler drops whichever is not `DIGEST_HOUR_ET` by
  `localHour(event.scheduledTime)`. That is how 8am Eastern holds year-round without hand-editing
  the crontab at each DST boundary. Adding a third morning trigger means adding its UTC hour to
  that comparison, or it will post a second digest.

Where things post (resolved by `/channels?key=`, which names each webhook's channel):
- **#recap** — weekly recap and the monthly review (`STATS || DUE || DEFAULT`)
- **#due-today** — the daily digest, edited in place (bot + `DISCORD_DUE_CHANNEL_ID`)
- **#chores-activity** — per-issue echo and the archive summary (`WEBHOOK_<TEAM> || DEFAULT`)
- **#projects-activity**, **#bot-log** — PRJ team, admin
`DISCORD_WEBHOOK_DEFAULT` and `DISCORD_WEBHOOK_CHO` currently point at the same channel, so the
team override is a no-op. Harmless, but don't read it as evidence they are meant to differ.

Title lookups: exact beats substring (`pickBestMatch`)
- `findActiveByTitle` matches on SUBSTRING, so "laundry" hits both **Laundry** and **Put away
  laundry** — and those two are due the same Saturday, so the old due-date sort chose between them
  arbitrarily. `/chores done chore:Laundry` could resolve the wrong chore.
- `pickBestMatch(matches, text)` prefers an exact (trimmed, case-insensitive) title and only falls
  back to soonest-due among substring hits. Used by `markChoreDone`, `cancelChore` and
  `pickChore` — each had its own copy of the sort. It does not mutate its input.
- Anything new that resolves a chore from user-typed text goes through it. Overlapping titles are
  normal now ("Laundry" / "Put away laundry"), so substring-only matching is a live hazard.

## Tests
`npm test` — Node's built-in runner (`node --test`), no dependencies to install. Files live in
`test/*.test.mjs`.
- **`node --test test/` silently finds nothing** and reports a phantom failure. The script uses the
  quoted glob `"test/**/*.test.mjs"`, which Node expands itself. Don't "simplify" it to a directory.
- Everything tested is **pure**: no network, no D1, no Discord. The seams that make that possible
  are `scheduleFromConfig`, `choreStreak`, `choreOutcome`, `computeStats`, `targetDayOfMonth`,
  `isDueToday` and the message builders. Keep new logic separable the same way — if a behaviour can only be checked by
  hitting Linear, it's in the wrong place.
- `test/parity.test.mjs` is a **structural guard**, not an example-based test: it walks what
  `parseLabelConfig` can set and fails if any schedule-relevant key doesn't reach
  `scheduleFromConfig`. Adding a directive that bypasses the shared builder breaks the build. If a
  new config key genuinely isn't schedule-related, add it to `NOT_SCHEDULE` with a reason.
- `test/widget.test.mjs` **renders the page and compiles the emitted script** with `node:vm`. A
  syntax check of `widgetpage.js` always passes, because the broken code lives inside a string.
- `test/modules.test.mjs` imports every module (auto-discovered from `src/*.js`, so a new module
  is covered without editing the test). `node --check` cannot catch a function that is called but
  never imported — that shipped once and this is what catches it.
- `test/window.test.mjs` opens with a test that simply **calls every export**. `node --check`
  accepts a cross-scope ReferenceError — a helper defined in one function and used in another —
  and that exact bug has shipped green here. Calling a function is the only check that finds it.
- One test is **skipped on purpose**, with its reason in the skip message: the shared widget page
  still contains the leisure tracker's markup and script. It flips to a pass when that's fixed.
- When adding a guard, **mutation-test it**: break the thing deliberately, confirm the suite fails
  with a useful message, then restore. A guard that can't fail is decoration.
- **Restore a mutation from a copy, never with `git checkout <file>`.** Mid-task the file also
  holds unstaged work, and `git checkout` reverts it to HEAD — the whole file, not just the
  mutation. That wiped a finished `src/stats.js` on 2026-12-05 and it had to be rewritten. Copy
  the file aside first and copy it back.

## Gotchas
- **Deploy → commit → push, same turn.** After every `npm run deploy`, immediately
  `git add -A && git commit && git push`. The repo must match what's deployed (a future GH
  Action will make push-to-deploy the trigger).
- **node/npm aren't on PATH in fresh shells here.** Prepend:
  `$env:Path = [Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [Environment]::GetEnvironmentVariable("Path","User")`
  before npm/wrangler. Git remote is SSH globally (`insteadOf` rewrite) — pushes need no auth prompt.
- **After editing slash commands** (`src/commands.js`), re-register by hitting
  **`/register-commands?key=<CRON_KEY>`** (uses the bot token already in Cloudflare, derives app
  id, auto-detects guild). `scripts/register-commands.js` is the local fallback.
- **Worker secrets are write-only** — you can't read `DISCORD_BOT_TOKEN` back out of wrangler.
  Slash-command mutations are safe without a secret (Ed25519-verified + guild-gated), unlike the
  keyed HTTP toolkit endpoints.
- **`LINEAR_API_KEY` is a dedicated bot user** (display name "muffin" / Chore Bot), not Alex's
  personal key. Linear forbids editing a comment authored by a *different* user
  ("Cannot modify Comment"), so code that refreshes comments (`annotateTemplates`, pause-cycle
  comments) must look up the viewer (`getViewerId`) and edit only its own comments, creating a
  fresh one otherwise.
- **Match identity by Linear user id, never name strings.** `name` and `displayName` diverge:
  - Alex: name `Alex`, displayName `kalinowski89`, id `04d81d50-eadf-42f8-81a2-c2a6fdb54f3e` (Discord OddRanger maps here)
  - Kristal: name `Kristal`, displayName `kristalwhelan1`, id `46625b52-b6c9-4593-b2a9-177844f2cb13`
  - muffin (bot): id `34acd77e-416d-4e50-97c7-4cb3c96f040c`
  Ownership checks compare ids (`resolveCaller id === issue.assignee.id`). For friendly Discord
  display, prefer `name` over `displayName`.

---

## Discussed and deliberately NOT built (2026-12-05)

Recorded so the reasoning isn't re-derived from scratch, and so these aren't mistaken for bugs.

- **A real `Missed` workflow state.** Linear type `canceled`, told apart from a true cancellation
  by **name** rather than type, set by the sweep before archiving. It would replace the current
  inference-from-absence and make a dead instance visibly dead in Linear instead of looking
  pending. Blocked on a manual step: workflow states cannot be created through the Linear API, so
  the state has to be added in team settings first. **Left here on purpose, not forgotten.**
- **Collision-based sweeping.** The sweep's threshold is absolute
  (`max(SWEEP_GRACE_DAYS, ownWindow + 1)`), which for a 3×/week chore is roughly three
  occurrences — so `Brush Nero` carries ~3 live instances at a time. The alternative discussed was
  "archive an instance once a later one of the same chore exists and this one never got done",
  which scales with cadence instead of needing a tuned number, and can never archive the only
  instance. Not built.
- **Rolling intervals from last completion** (`every: Nd` anchored on completion rather than on
  the calendar). Rejected after checking the data: it breaks externally-fixed days (Trash is
  Monday because the truck comes Tuesday; Prep for Cooper follows the robot's run days) and is
  incoherent for chores that run three times a week. The completion-window work above addressed
  the actual complaint instead.
- **A quota model for multiple-times-a-week chores** ("3× this week, any days"). Rejected
  explicitly: the weekdays are wanted as a *rhythm*. `toPeriodEnd` gives the same forgiveness
  without discarding the days.
- **Chore interval right-sizing.** Several chores complete much slower than their label claims.
  Reviewed one at a time rather than in bulk, because the raw averages are contaminated by cadence
  changes and pauses — `Sweep/vacuum upstairs` looked 3× over-scheduled only because it *was*
  weekly until early November, and `Grocery shop` looked twice as slow as it is because of one
  dead July–September stretch. **Always check a chore's due-date spacing for a cadence change
  before recommending a new interval.** Still open: `Mow lawn` generates out of season (its
  recent record is cancel, cancel, miss) and wants a seasonal answer, not a longer interval.
