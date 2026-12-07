// Linear GraphQL client and query/mutation helpers used by the cron, the
// real-time webhook handler, and the manual toolkit endpoints.

import { choreProjects, recurringProject } from "./config.js";

const LINEAR_API = "https://api.linear.app/graphql";

async function linearQuery(env, query, variables = {}) {
  const res = await fetch(LINEAR_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: env.LINEAR_API_KEY,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) {
    console.error("Linear API errors:", JSON.stringify(json.errors));
    throw new Error(json.errors?.[0]?.message || "Linear API error");
  }
  return json.data;
}

// Issues with a due date on or before `today + DUE_LOOKAHEAD_DAYS`,
// excluding completed/canceled work.
// `daysOverride` lets the digest pull the whole week in one query while other
// callers keep the narrower DUE_LOOKAHEAD_DAYS window.
export async function fetchDueIssues(env, daysOverride) {
  const lookahead = Number.isFinite(daysOverride)
    ? daysOverride
    : parseInt(env.DUE_LOOKAHEAD_DAYS || "3", 10);
  const until = new Date(Date.now() + lookahead * 86_400_000)
    .toISOString()
    .slice(0, 10);

  // The date is interpolated (it's our own value, fixed YYYY-MM-DD format) to
  // avoid declaring Linear's scalar type name in the query.
  const query = `
    query DueIssues {
      issues(
        first: 100
        filter: {
          dueDate: { lte: "${until}" }
          state: { type: { nin: ["completed", "canceled"] } }
        }
      ) {
        nodes {
          id
          identifier
          title
          dueDate
          url
          assignee { name }
          team { id key }
          labels { nodes { name } }
        }
      }
    }`;

  const data = await linearQuery(env, query);
  return (data.issues?.nodes || [])
    .filter((i) => i.dueDate)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

// Counts active (non-archived) issues — the figure that matters for the free
// plan's 250 cap. Linear's `issues` query excludes archived issues by default.
// Pages until exhausted or `hardCap` is reached so we never loop unbounded.
// What's actually consuming Linear's free-plan active-issue cap, broken down by
// project and state. Linear's `issues` query excludes archived by default, so
// this counts exactly what the 250 limit counts — including COMPLETED issues
// that haven't been archived yet, which are easy to forget and often the
// biggest single bucket.
export async function fetchActiveBreakdown(env, hardCap = 600) {
  const rows = [];
  let after = null;
  let hasNext = true;
  while (hasNext && rows.length < hardCap) {
    const query = `
      query Breakdown($after: String) {
        issues(first: 100, after: $after) {
          nodes {
            identifier dueDate completedAt
            state { type }
            project { name }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`;
    const data = await linearQuery(env, query, { after });
    const conn = data.issues;
    rows.push(...(conn?.nodes || []));
    hasNext = !!conn?.pageInfo?.hasNextPage;
    after = conn?.pageInfo?.endCursor;
  }
  return { rows, capped: hasNext };
}

export async function fetchActiveIssueCount(env, hardCap = 500) {
  let count = 0;
  let after = null;
  let hasNext = true;
  while (hasNext && count < hardCap) {
    const query = `
      query Count($after: String) {
        issues(first: 100, after: $after) {
          nodes { id }
          pageInfo { hasNextPage endCursor }
        }
      }`;
    const data = await linearQuery(env, query, { after });
    const conn = data.issues;
    count += conn.nodes.length;
    hasNext = conn.pageInfo.hasNextPage;
    after = conn.pageInfo.endCursor;
  }
  return { count, capped: hasNext };
}

// A team's id never changes, but this was re-queried on every call — including
// once per keystroke from the slash-command autocomplete, which has a hard 3s
// budget it cannot defer. Cached for the life of the isolate. Failures are not
// cached, so a transient error doesn't stick.
const teamIdCache = new Map();
export async function getTeamId(env, teamKey) {
  if (teamIdCache.has(teamKey)) return teamIdCache.get(teamKey);
  const query = `
    query TeamByKey($key: String!) {
      teams(filter: { key: { eq: $key } }, first: 1) {
        nodes { id }
      }
    }`;
  const data = await linearQuery(env, query, { key: teamKey });
  const id = data.teams?.nodes?.[0]?.id || null;
  if (id) teamIdCache.set(teamKey, id);
  return id;
}

export async function getProjectId(env, name) {
  const query = `
    query ProjectByName($name: String!) {
      projects(first: 1, filter: { name: { eq: $name } }) {
        nodes { id }
      }
    }`;
  const data = await linearQuery(env, query, { name });
  return data.projects?.nodes?.[0]?.id || null;
}

export async function createIssue(env, { teamId, title, description, dueDate, labelIds, assigneeId, stateId, projectId }) {
  const mutation = `
    mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue { identifier url }
      }
    }`;
  const input = { teamId, title };
  if (description) input.description = description;
  if (dueDate) input.dueDate = dueDate;
  if (labelIds?.length) input.labelIds = labelIds;
  if (assigneeId) input.assigneeId = assigneeId;
  if (stateId) input.stateId = stateId;
  if (projectId) input.projectId = projectId;
  const data = await linearQuery(env, mutation, { input });
  return data.issueCreate;
}

// A team's "Done" workflow state id (by name, falling back to the "completed"
// type) — used to mark a chore done.
export async function getDoneStateId(env, teamId) {
  const query = `
    query States($teamId: ID!) {
      workflowStates(first: 50, filter: { team: { id: { eq: $teamId } } }) {
        nodes { id name type }
      }
    }`;
  const data = await linearQuery(env, query, { teamId });
  const nodes = data.workflowStates?.nodes || [];
  const byName = nodes.find((s) => s.name.toLowerCase() === "done");
  const byType = nodes.find((s) => s.type === "completed");
  return (byName || byType)?.id || null;
}

// A team's "Canceled" workflow state id (by name, falling back to the
// "canceled" type) — used to drop a chore you've decided not to do, as distinct
// from one you actually did.
export async function getCanceledStateId(env, teamId) {
  const query = `
    query States($teamId: ID!) {
      workflowStates(first: 50, filter: { team: { id: { eq: $teamId } } }) {
        nodes { id name type }
      }
    }`;
  const data = await linearQuery(env, query, { teamId });
  const nodes = data.workflowStates?.nodes || [];
  const byName = nodes.find((s) => ["canceled", "cancelled"].includes(s.name.toLowerCase()));
  const byType = nodes.find((s) => s.type === "canceled");
  return (byName || byType)?.id || null;
}

// Cancel the best-matching active chore: it stops being work you owe, but is
// recorded as "decided not to" rather than counted as done. Mirrors
// markChoreDone so both surfaces behave the same.
export async function cancelChore(env, match) {
  const matches = await findActiveByTitle(env, match, choreProjects(env));
  if (!matches.length) return { ok: false, message: `No active task matching "${match}"` };
  const issue = pickBestMatch(matches, match);
  const stateId = await getCanceledStateId(env, issue.team.id);
  if (!stateId) return { ok: false, message: "No Canceled state found on this team" };
  const res = await setIssueState(env, issue.id, stateId);
  return res?.success
    ? { ok: true, title: issue.title, message: `Canceled "${issue.title}"` }
    : { ok: false, message: "Update failed" };
}

// Title-matched snooze, mirroring cancelChore/markChoreDone so the widget's
// button is the same shape as its other actions. `today` is passed in because
// the Eastern-calendar helper lives in recurring.js, which imports from here.
export async function snoozeChore(env, match, today) {
  const matches = await findActiveByTitle(env, match, choreProjects(env));
  if (!matches.length) return { ok: false, message: `No active task matching "${match}"` };
  const issue = pickBestMatch(matches, match);
  const r = await snoozeIssue(env, issue.id, { dueDate: issue.dueDate, today, days: 1 });
  return r.ok
    ? { ok: true, title: issue.title, to: r.to, message: `Snoozed "${issue.title}" to ${r.to}` }
    : { ok: false, message: "Update failed" };
}

// Pick which of several title matches the user meant.
//
// findActiveByTitle matches on SUBSTRING, so "laundry" hits both "Laundry" and
// "Put away laundry". Those two are due the same day, so a bare due-date sort
// chose between them arbitrarily — and `/chores done chore:Laundry` could mark
// the wrong chore done. An exact title always wins; only when nothing matches
// exactly do we fall back to soonest-due among the substring hits.
export function pickBestMatch(matches, text) {
  if (!matches?.length) return null;
  const want = (text || "").trim().toLowerCase();
  const exact = matches.filter((m) => (m.title || "").trim().toLowerCase() === want);
  const pool = exact.length ? exact : matches;
  return [...pool].sort((a, b) =>
    (a.dueDate || "9999-99-99").localeCompare(b.dueDate || "9999-99-99"),
  )[0];
}

// Active (non-done) chores across the given project(s) whose title contains
// `text` (case-insensitive; empty matches all). Accepts a name or an array.
export async function findActiveByTitle(env, text, projects) {
  const list = Array.isArray(projects) ? projects : [projects];
  const query = `
    query Match($text: String!, $projects: [String!]!) {
      issues(
        first: 25
        filter: {
          project: { name: { in: $projects } }
          state: { type: { nin: ["completed", "canceled"] } }
          title: { containsIgnoreCase: $text }
        }
      ) {
        nodes { id title dueDate assignee { id name } team { id } }
      }
    }`;
  const data = await linearQuery(env, query, { text: text || "", projects: list });
  return data.issues?.nodes || [];
}

// Push/set an issue's due date (YYYY-MM-DD). Used by the /chore snooze command.
export async function updateIssueDueDate(env, id, dueDate) {
  const mutation = `
    mutation SetDue($id: String!, $dueDate: TimelessDate!) {
      issueUpdate(id: $id, input: { dueDate: $dueDate }) {
        success
        issue { identifier title dueDate }
      }
    }`;
  const data = await linearQuery(env, mutation, { id, dueDate });
  return data.issueUpdate;
}

// Recurring templates whose title contains `text` (for /chore pause chore:).
export async function findTemplatesByTitle(env, text, projectName) {
  const query = `
    query FindTpl($text: String!, $name: String!) {
      issues(
        first: 25
        filter: {
          project: { name: { eq: $name } }
          title: { containsIgnoreCase: $text }
        }
      ) {
        nodes {
          id
          title
          labels { nodes { id name } }
          comments { nodes { id body createdAt } }
        }
      }
    }`;
  const data = await linearQuery(env, query, { text, name: projectName });
  return data.issues?.nodes || [];
}

// Replace an issue's label set (used to add/remove the `paused` label).
export async function updateIssueLabels(env, id, labelIds) {
  const mutation = `
    mutation SetLabels($id: String!, $labelIds: [String!]!) {
      issueUpdate(id: $id, input: { labelIds: $labelIds }) { success }
    }`;
  const data = await linearQuery(env, mutation, { id, labelIds });
  return data.issueUpdate;
}

// Assign (or reassign) an issue — used by the digest "claim" action.
export async function assignIssue(env, id, assigneeId) {
  const mutation = `
    mutation Assign($id: String!, $a: String!) {
      issueUpdate(id: $id, input: { assigneeId: $a }) {
        success
        issue { identifier assignee { name } }
      }
    }`;
  const data = await linearQuery(env, mutation, { id, a: assigneeId });
  return data.issueUpdate;
}

// Clear an issue's assignee (send it back to the unassigned pool).
export async function unassignIssue(env, id) {
  const mutation = `
    mutation Unassign($id: String!) {
      issueUpdate(id: $id, input: { assigneeId: null }) {
        success
        issue { identifier }
      }
    }`;
  const data = await linearQuery(env, mutation, { id });
  return data.issueUpdate;
}

export async function setIssueState(env, id, stateId) {
  const mutation = `
    mutation SetState($id: String!, $stateId: String!) {
      issueUpdate(id: $id, input: { stateId: $stateId }) {
        success
        issue { identifier title }
      }
    }`;
  const data = await linearQuery(env, mutation, { id, stateId });
  return data.issueUpdate;
}

// Mark the best-matching active chore done by (fuzzy) title — soonest-due wins.
// Shared by the /done endpoint, the widget and the digest dropdown.
export async function markChoreDone(env, match) {
  const matches = await findActiveByTitle(env, match, choreProjects(env));
  if (!matches.length) return { ok: false, message: `No active task matching "${match}"` };
  const issue = pickBestMatch(matches, match);
  const stateId = await getDoneStateId(env, issue.team.id);
  if (!stateId) return { ok: false, message: "No Done state found" };
  const res = await setIssueState(env, issue.id, stateId);
  return res?.success
    ? { ok: true, title: issue.title, message: `Marked "${issue.title}" done` }
    : { ok: false, message: "Update failed" };
}

// Resolve a team's "Todo" workflow state id (by name, falling back to the
// "unstarted" type) so spawned chores land in Todo, not Backlog.
export async function getTodoStateId(env, teamId) {
  const query = `
    query States($teamId: ID!) {
      workflowStates(first: 50, filter: { team: { id: { eq: $teamId } } }) {
        nodes { id name type }
      }
    }`;
  const data = await linearQuery(env, query, { teamId });
  const nodes = data.workflowStates?.nodes || [];
  const byName = nodes.find((s) => s.name.toLowerCase() === "todo");
  const byType = nodes.find((s) => s.type === "unstarted");
  return (byName || byType)?.id || null;
}

// Look up a single issue by its human identifier (e.g. "CHO-12").
export async function getIssueByIdentifier(env, identifier) {
  const m = identifier.match(/^([A-Za-z]+)-(\d+)$/);
  if (!m) return null;
  const key = m[1].toUpperCase();
  const num = parseInt(m[2], 10);
  const query = `
    query ByNum {
      issues(first: 1, filter: { team: { key: { eq: "${key}" } }, number: { eq: ${num} } }) {
        nodes {
          id
          title
          description
          dueDate
          team { id }
          assignee { id }
          labels { nodes { id } }
        }
      }
    }`;
  const data = await linearQuery(env, query);
  return data.issues?.nodes?.[0] || null;
}

// Open work with NO due date — the "I've got a spare hour, what's going?" pool.
// These are invisible everywhere else: every other query filters on a due date,
// so an undated issue never reaches the digest or the widget and simply rots.
// Oldest first, since age is the only ranking signal available without asking
// anyone to maintain priorities by hand.
export async function fetchUndatedActive(env, limit = 25) {
  const n = Math.max(1, Math.min(100, limit));
  const query = `
    query Undated {
      issues(
        first: ${n}
        orderBy: createdAt
        filter: {
          dueDate: { null: true }
          state: { type: { nin: ["completed", "canceled", "backlog"] } }
        }
      ) {
        nodes {
          id identifier title url createdAt
          project { name }
          assignee { name }
          team { id key }
        }
      }
    }`;
  const data = await linearQuery(env, query);
  return (data.issues?.nodes || []).sort((a, b) =>
    (a.createdAt || "").localeCompare(b.createdAt || ""),
  );
}

// Chores due on/after `since`, for the weekly recap. Archived issues are
// INCLUDED deliberately: the Monday cron sweeps last week's unfinished chores
// (step 1) before the recap runs (step 4), so excluding archived meant the
// recap couldn't see the very misses that had just been swept and reported a
// flatteringly small number.
// Paginated. `first: 250` alone was SILENTLY TRUNCATING: 250 issues only reaches
// back about 66 days for this team (verified against live data — the page ended
// at Aug 10 with hasNextPage true), while callers ask for 120 days. Truncation
// made `marks.js` understate slip streaks and could make a "who last completed
// this" lookup come back empty for an infrequent chore even though a completion
// existed. Linear won't order `issues` by completedAt, so there was no safe way
// to pick which 250 to keep — the fix is to fetch them all.
export async function fetchChoreHistory(env, teamId, since, { maxPages = 5 } = {}) {
  const query = `
    query History($teamId: ID!, $after: String) {
      issues(
        first: 250
        after: $after
        includeArchived: true
        filter: {
          team: { id: { eq: $teamId } }
          dueDate: { gte: "${since}" }
        }
      ) {
        nodes { identifier title dueDate completedAt assignee { name } state { type } }
        pageInfo { hasNextPage endCursor }
      }
    }`;
  const out = [];
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const data = await linearQuery(env, query, { teamId, after });
    const conn = data.issues;
    out.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage) return out;
    after = conn.pageInfo.endCursor;
  }
  // Bounded so a runaway history can't eat the subrequest budget. Loud, because
  // silently returning partial history is the bug this function just fixed.
  console.warn(`fetchChoreHistory: stopped at maxPages=${maxPages}; history may be partial`);
  return out;
}

// Recently completed chores across the team, titles first. Deliberately small
// and un-archived: this feeds the `needswork` autocomplete, which must answer
// inside Discord's 3s window. The old path called fetchChoreHistory (250 nodes,
// includeArchived, 30 days) once per keystroke.
export async function fetchRecentCompleted(env, teamId, { days = 14, first = 50 } = {}) {
  const query = `
    query RecentDone($teamId: ID!) {
      issues(
        first: ${first}
        filter: {
          team: { id: { eq: $teamId } }
          state: { type: { eq: "completed" } }
          completedAt: { gte: "-P${days}D" }
        }
      ) {
        nodes { title completedAt assignee { name } }
      }
    }`;
  const data = await linearQuery(env, query, { teamId });
  return (data.issues?.nodes || []).sort((a, b) =>
    (b.completedAt || "").localeCompare(a.completedAt || ""),
  );
}

// Chores that WERE on the board and are now resolved, for the window
// [from, to]. The digest needs these because a person who finishes everything
// otherwise vanishes from it entirely — and a missing section looks exactly
// like "their chores never generated", which is alarming rather than reassuring.
//
// `canceledAt` is selected alongside `completedAt`: a cancelled chore has no
// completion timestamp, and without it there is no way to tell a chore cleared
// today from one cleared last week.
export async function fetchResolvedDueBy(env, from, to) {
  const query = `
    query ResolvedDue {
      issues(
        first: 100
        filter: {
          dueDate: { gte: "${from}", lte: "${to}" }
          state: { type: { in: ["completed", "canceled"] } }
        }
      ) {
        nodes {
          id
          identifier
          title
          dueDate
          completedAt
          canceledAt
          url
          assignee { name }
          team { id key }
          project { name }
        }
      }
    }`;
  const data = await linearQuery(env, query);
  return data.issues?.nodes || [];
}

// True if the team still has any active issue due on or before `onOrBefore`.
// Used to detect when completing a chore clears the day's plate.
export async function anyOpenDueByTeam(env, teamId, onOrBefore) {
  const query = `
    query OpenDue($teamId: ID!) {
      issues(
        first: 1
        filter: {
          team: { id: { eq: $teamId } }
          dueDate: { lte: "${onOrBefore}" }
          state: { type: { nin: ["completed", "canceled"] } }
        }
      ) {
        nodes { id }
      }
    }`;
  const data = await linearQuery(env, query, { teamId });
  return (data.issues?.nodes || []).length > 0;
}

// All workspace users — used to resolve rotation member names/emails to IDs.
export async function getUsers(env) {
  const query = `query { users(first: 250) { nodes { id name displayName email } } }`;
  const data = await linearQuery(env, query);
  return data.users?.nodes || [];
}

// Open (non-completed, non-canceled) spawned chores in a team with an exact
// title. `project: { null: true }` excludes the template tickets that live in
// the Recurring project — otherwise "replace" would archive the template.
export async function findOpenIssuesByTitle(env, teamId, title) {
  const query = `
    query OpenByTitle($teamId: ID!, $title: String!) {
      issues(
        first: 50
        filter: {
          team: { id: { eq: $teamId } }
          title: { eq: $title }
          project: { null: true }
          state: { type: { nin: ["completed", "canceled"] } }
        }
      ) {
        nodes { id identifier dueDate }
      }
    }`;
  const data = await linearQuery(env, query, { teamId, title });
  return data.issues?.nodes || [];
}

// Active (non-completed/canceled) issues assigned to a user, for the /tasks
// Discord command.
export async function fetchAssignedActiveIssues(env, assigneeId) {
  const query = `
    query Assigned($id: ID!) {
      issues(
        first: 100
        filter: {
          assignee: { id: { eq: $id } }
          state: { type: { nin: ["completed", "canceled"] } }
        }
      ) {
        nodes { identifier title description dueDate url state { name } team { key } project { name } }
      }
    }`;
  const data = await linearQuery(env, query, { id: assigneeId });
  return data.issues?.nodes || [];
}

// All of a user's dated chores (open + completed, excluding canceled) due within
// [since, until] (YYYY-MM-DD). Used to compute the daily completion streak.
// Feeds the widget/`/status` streak and nothing else, so it must see exactly
// what the streak counts (see ./streak.js):
//   * `includeArchived: true` — the sweep archives missed chores, so without it
//     the walk couldn't see the very misses that should break a run, and days
//     whose issues had all been archived looked chore-free and got bridged. Same
//     trap as `fetchChoreHistory`.
//   * **No `canceled` filter.** Excluding cancelled issues in the *query* meant a
//     day whose only chore was cancelled arrived here with zero issues and was
//     bridged as chore-free instead of counted as resolved — which is why the
//     widget read 4 while the dashboard read 5 for the same person.
export async function fetchAssignedDueInWindow(env, assigneeId, since, until) {
  const query = `
    query DueWindow($id: ID!) {
      issues(
        first: 250
        includeArchived: true
        filter: {
          assignee: { id: { eq: $id } }
          dueDate: { gte: "${since}", lte: "${until}" }
        }
      ) {
        nodes { dueDate completedAt project { name } state { type } }
      }
    }`;
  const data = await linearQuery(env, query, { id: assigneeId });
  return data.issues?.nodes || [];
}

// Issues assigned to a user completed in the last ~2 days (caller filters to the
// exact Eastern "today"). Used for the widget's "done today" list.
export async function fetchRecentCompletedAssigned(env, assigneeId) {
  const query = `
    query Completed($id: ID!) {
      issues(
        first: 50
        filter: {
          assignee: { id: { eq: $id } }
          state: { type: { eq: "completed" } }
          completedAt: { gte: "-P2D" }
        }
      ) {
        nodes { identifier title dueDate url completedAt project { name } }
      }
    }`;
  const data = await linearQuery(env, query, { id: assigneeId });
  return data.issues?.nodes || [];
}

// Active dated issues for an ICS calendar feed — every team/project, so the
// calendar reflects all of someone's dated work (chores + shed project + etc.),
// not just chores. `who` is either { assigneeId } (a person's issues) or
// { unassigned: true } (the grab pool). The Recurring-template project is
// excluded (those are definitions, not real tasks); undated issues are dropped.
export async function fetchChoresForCalendar(env, who) {
  const assignee = who.unassigned ? "assignee: { null: true }" : "assignee: { id: { eq: $aid } }";
  const vars = who.unassigned ? "" : "($aid: ID!)";
  const query = `
    query Cal${vars} {
      issues(
        first: 250
        filter: {
          state: { type: { nin: ["completed", "canceled"] } }
          ${assignee}
        }
      ) {
        nodes { identifier title dueDate url description assignee { name } project { name } }
      }
    }`;
  const variables = who.unassigned ? {} : { aid: who.assigneeId };
  const data = await linearQuery(env, query, variables);
  const recurring = recurringProject(env);
  return (data.issues?.nodes || []).filter((i) => i.dueDate && i.project?.name !== recurring);
}

// Project names (for the /project command's autocomplete).
export async function fetchProjectNames(env) {
  const query = `query { projects(first: 50) { nodes { name } } }`;
  const data = await linearQuery(env, query);
  return (data.projects?.nodes || []).map((p) => p.name);
}

// Active (non-done) issues in a given project, for /project.
export async function fetchActiveByProject(env, projectName) {
  const query = `
    query ByProject($name: String!) {
      issues(
        first: 100
        filter: {
          project: { name: { eq: $name } }
          state: { type: { nin: ["completed", "canceled"] } }
        }
      ) {
        nodes { title dueDate url assignee { name } }
      }
    }`;
  const data = await linearQuery(env, query, { name: projectName });
  return data.issues?.nodes || [];
}

// Active (non-done) issues with no assignee, for /unassigned. Recurring
// templates are filtered out by the caller (by project name).
export async function fetchUnassignedActive(env) {
  const query = `
    query Unassigned {
      issues(
        first: 100
        filter: {
          assignee: { null: true }
          state: { type: { nin: ["completed", "canceled"] } }
        }
      ) {
        nodes { id title dueDate url project { name } team { id } }
      }
    }`;
  const data = await linearQuery(env, query);
  return data.issues?.nodes || [];
}

// All non-archived spawned chores in the chores project — one query that feeds
// week-generation dedup (per title+dueDate), overdue cleanup, and load seeding.
// Returns { id, title, dueDate, assignee{id}, state{type} }.
export async function fetchSpawned(env, teamId, projectName) {
  const query = `
    query Spawned($teamId: ID!, $project: String!) {
      issues(
        first: 250
        filter: { team: { id: { eq: $teamId } }, project: { name: { eq: $project } } }
      ) {
        nodes { id title dueDate assignee { id } state { type } labels { nodes { name } } }
      }
    }`;
  const data = await linearQuery(env, query, { teamId, project: projectName });
  return data.issues?.nodes || [];
}

// Recent spawned chores in the chores project (archived included) for
// last-assignee lookup — one query feeds the rotation for the whole week.
export async function fetchRecentSpawned(env, teamId, projectName) {
  const query = `
    query RecentSpawned($teamId: ID!, $project: String!) {
      issues(
        first: 250
        includeArchived: true
        filter: { team: { id: { eq: $teamId } }, project: { name: { eq: $project } } }
      ) {
        nodes { title createdAt assignee { id } }
      }
    }`;
  const data = await linearQuery(env, query, { teamId, project: projectName });
  return data.issues?.nodes || [];
}

// Templates with their label names and existing comments — for annotating each
// template with a human-readable schedule comment.
export async function fetchTemplatesForAnnotation(env, projectName) {
  const query = `
    query Annotate($name: String!) {
      issues(first: 100, filter: { project: { name: { eq: $name } } }) {
        nodes {
          id
          title
          description
          labels { nodes { name } }
          comments { nodes { id body user { id } } }
        }
      }
    }`;
  const data = await linearQuery(env, query, { name: projectName });
  return data.issues?.nodes || [];
}

// The user the API key acts as (so we only edit comments we authored — Linear
// forbids modifying another user's comment).
export async function getViewerId(env) {
  const data = await linearQuery(env, `query { viewer { id } }`);
  return data.viewer?.id || null;
}

// Delete a comment (bot can delete its own; used to clean up stray notes).
export async function deleteComment(env, id) {
  const mutation = `mutation Del($id: String!) { commentDelete(id: $id) { success } }`;
  const data = await linearQuery(env, mutation, { id });
  return data.commentDelete;
}

// Create or update a comment on an issue.
export async function upsertComment(env, issueId, commentId, body) {
  if (commentId) {
    const m = `mutation Update($id: String!, $body: String!) {
      commentUpdate(id: $id, input: { body: $body }) { success }
    }`;
    return (await linearQuery(env, m, { id: commentId, body })).commentUpdate;
  }
  const m = `mutation Create($issueId: String!, $body: String!) {
    commentCreate(input: { issueId: $issueId, body: $body }) { success }
  }`;
  return (await linearQuery(env, m, { issueId, body })).commentCreate;
}

// Reads recurring-chore template tickets from a Linear project (default
// "Recurring"). Each template's cadence lives in its description; its labels
// (e.g. a room) are carried onto every spawned copy.
export async function fetchRecurringTemplates(env, projectName) {
  const query = `
    query Templates($name: String!) {
      issues(first: 100, filter: { project: { name: { eq: $name } } }) {
        nodes {
          title
          description
          url
          team { id key }
          labels { nodes { id name } }
          assignee { id name }
        }
      }
    }`;
  const data = await linearQuery(env, query, { name: projectName });
  return data.issues?.nodes || [];
}

// Completed chores in `projectName` finished before `beforeIso` (auto-archive,
// to keep the active-issue count under Linear's free-tier cap).
// Resolved chores old enough to archive, across the given projects. Covers
// BOTH completed and canceled work:
//   - canceled issues have no `completedAt`, so a completedAt-only filter
//     silently skipped them forever and they accumulated against the cap;
//   - restricting to one project left the other's finished work stranded too.
// Each state is queried separately because they key off different timestamps,
// and a failure in one shouldn't take out the other.
export async function fetchArchivableBefore(env, projectNames, beforeIso, limit) {
  const n = Math.max(1, Math.min(100, limit || 50));
  const names = (Array.isArray(projectNames) ? projectNames : [projectNames]).filter(Boolean);
  if (!names.length) return [];

  const run = async (stateType, dateField) => {
    const query = `
      query Old($names: [String!]!) {
        issues(
          first: ${n}
          filter: {
            project: { name: { in: $names } }
            state: { type: { eq: "${stateType}" } }
            ${dateField}: { lt: "${beforeIso}" }
          }
        ) {
          nodes { id identifier state { type } }
        }
      }`;
    try {
      const data = await linearQuery(env, query, { names });
      return data.issues?.nodes || [];
    } catch (e) {
      console.error(`Archivable lookup failed for ${stateType}:`, e.message);
      return [];
    }
  };

  const [done, canceled] = await Promise.all([
    run("completed", "completedAt"),
    run("canceled", "canceledAt"),
  ]);
  // Split the per-run budget between the two rather than concatenating and
  // truncating: completed chores always outnumber canceled ones, so a plain
  // slice would hand the entire allowance to `completed` every run and the
  // canceled backlog would never drain — the exact bug this change exists to
  // fix. Whichever list is short gives its unused share to the other.
  const half = Math.ceil(n / 2);
  const takeDone = done.slice(0, Math.max(half, n - canceled.length));
  const takeCanceled = canceled.slice(0, n - takeDone.length);
  return [...takeDone, ...takeCanceled];
}

// Title + current assignee for one issue. Used before a take-over so the
// notification can name who it was taken from — the mutation only reports the
// new state, so the previous owner has to be read first.
export async function fetchIssueBrief(env, id) {
  const query = `
    query Brief($id: String!) {
      issue(id: $id) { identifier title url assignee { id name } labels { nodes { id name } } }
    }`;
  try {
    const data = await linearQuery(env, query, { id });
    return data.issue || null;
  } catch (e) {
    console.error("issue brief lookup failed:", e.message);
    return null;
  }
}

// Bring an issue back out of the archive. The overdue sweep archives work
// unfinished, so a mistake there (or a chore moved to a date the generator
// doesn't produce) silently removes something real — this is the undo.
// Tag a chore as deliberately taken on. Automatic rebalancing — notably the
// opposite-pair repair — skips anything carrying this, so "I'll do both halves
// today" sticks instead of being undone by the next run. Best-effort: a failed
// tag must never fail the claim itself.
// Tag a chore as deliberately rescheduled, so the reconcile pass leaves it
// where it was put. Applied by `/chores snooze` and — via the webhook — by any
// due-date change made straight in Linear, because a date dragged by hand is
// just as deliberate as one moved by the command.
export async function markSnoozed(env, id) {
  try {
    const brief = await fetchIssueBrief(env, id);
    const existing = (brief?.labels?.nodes || []).map((l) => l.id);
    const [snoozeId] = await getLabelIds(env, ["snoozed"]);
    if (!snoozeId || existing.includes(snoozeId)) return false;
    const r = await updateIssueLabels(env, id, [...existing, snoozeId]);
    return !!r?.success;
  } catch (e) {
    console.error("markSnoozed failed:", e.message);
    return false;
  }
}

// Push a chore's due date out by `days`, ANCHORED TO TODAY when it's already
// overdue. Snoozing used to add days to the stored due date, so "+1 day" on
// something three days late just moved it to two days late — still overdue,
// still on the board. Useless for a one-tap button, and not what anyone means
// by "push it to tomorrow". A future-dated chore still moves relative to its
// own date, so snoozing never pulls a date earlier.
//
// Also applies the `snoozed` label, which is the thing that stops the reconcile
// pass treating a hand-moved date as a stale copy and archiving it overnight.
export async function snoozeIssue(env, id, { dueDate, today, days = 1 } = {}) {
  const base = !dueDate || dueDate < today ? today : dueDate;
  const [y, m, d] = base.split("-").map(Number);
  const to = new Date(Date.UTC(y, m - 1, d + Math.max(1, days))).toISOString().slice(0, 10);
  const res = await updateIssueDueDate(env, id, to);
  if (!res?.success) return { ok: false, to };
  const marked = await markSnoozed(env, id);
  return { ok: true, to, marked };
}

export async function markClaimed(env, id) {
  try {
    const brief = await fetchIssueBrief(env, id);
    const existing = (brief?.labels?.nodes || []).map((l) => l.id);
    const [claimedId] = await getLabelIds(env, ["claimed"]);
    if (!claimedId || existing.includes(claimedId)) return false;
    const r = await updateIssueLabels(env, id, [...existing, claimedId]);
    return !!r?.success;
  } catch (e) {
    console.error("markClaimed failed:", e.message);
    return false;
  }
}

export async function unarchiveIssue(env, id) {
  const mutation = `
    mutation Unarchive($id: String!) {
      issueUnarchive(id: $id) { success }
    }`;
  const data = await linearQuery(env, mutation, { id });
  return data.issueUnarchive;
}

export async function archiveIssue(env, id) {
  const mutation = `
    mutation Archive($id: String!) {
      issueArchive(id: $id) { success }
    }`;
  const data = await linearQuery(env, mutation, { id });
  return data.issueArchive;
}

// What Linear thinks our webhook registration looks like: whether it exists, is
// enabled, points at this Worker, and which resource types it sends. There was
// no way to see any of this from here, which is most of why a dead webhook was
// hard to distinguish from a bug in the handler.
export async function listWebhooks(env) {
  const query = `
    query Webhooks {
      webhooks(first: 25) {
        nodes { id label url enabled resourceTypes allPublicTeams team { key } }
      }
    }`;
  const data = await linearQuery(env, query);
  return data.webhooks?.nodes || [];
}

// Map of label id -> name across the workspace (for resolving webhook labelIds).
export async function getLabelNameMap(env) {
  const query = `query { issueLabels(first: 250) { nodes { id name } } }`;
  const data = await linearQuery(env, query);
  const map = {};
  for (const l of data.issueLabels?.nodes || []) map[l.id] = l.name;
  return map;
}

// Resolves label names (case-insensitive) to their IDs across the workspace.
export async function getLabelIds(env, names) {
  if (!names?.length) return [];
  const query = `
    query Labels {
      issueLabels(first: 250) { nodes { id name } }
    }`;
  const data = await linearQuery(env, query);
  const map = new Map(
    (data.issueLabels?.nodes || []).map((l) => [l.name.toLowerCase(), l.id]),
  );
  return names.map((n) => map.get(n.toLowerCase())).filter(Boolean);
}

// Everything the rolling pass needs about one team, in ONE request.
//
// Rolling chores are created from a completion WEBHOOK, which already spends
// ~15-18 subrequests rebuilding the digest, against a 50-subrequest cap. Asked
// separately, the project id, the user list and the chore history are three
// more round trips; GraphQL takes several root fields in one query, so they
// cost one. The Todo state is deliberately NOT folded in here — `getTodoStateId`
// owns which state counts as Todo, and a second copy of that choice is exactly
// the divergence this file has been bitten by before.
//
// `includeArchived` matters: a rolling chore's clock starts at the last
// COMPLETION, and completions get archived by the nightly sweep.
export async function fetchRollingContext(env, teamId, projectName) {
  const query = `
    query RollingContext($teamId: ID!, $project: String!) {
      projects(first: 1, filter: { name: { eq: $project } }) { nodes { id } }
      users(first: 250) { nodes { id name displayName email } }
      issues(
        first: 250
        includeArchived: true
        filter: { team: { id: { eq: $teamId } }, project: { name: { eq: $project } } }
      ) {
        nodes { id title dueDate completedAt archivedAt assignee { id } state { type } }
      }
    }`;
  const data = await linearQuery(env, query, { teamId, project: projectName });
  return {
    projectId: data.projects?.nodes?.[0]?.id || null,
    users: data.users?.nodes || [],
    issues: data.issues?.nodes || [],
  };
}
