// The watchlist: a plain FIFO queue of films and shows to watch, kept in the
// same D1 as the chore stats but deliberately NOTHING to do with chores. It
// does not appear in the digest, the chore widget or the weekly balance, and
// nothing here reads or writes a Linear issue. Its own table, its own command,
// its own page.
//
// WHY A QUEUE AND NOT THE CHANNEL. Links already get thrown into a Discord
// channel, which is a log: newest at the bottom, no order, nothing to take off
// the top and no way to say "watched". The missing part was never capture, it
// was state -- so this stores exactly the state a channel cannot: position,
// and whether a thing is still outstanding.
//
// OLDEST FIRST, always. The top of the list is whatever has waited longest, so
// the queue drains itself and nothing has to be curated. The cost is honest and
// worth stating: a documentary added in March will surface on a Friday night
// ahead of the thing added yesterday. `/watch skip` exists for that, and moves
// an item to the BACK rather than deleting it.

const SCHEMA = `CREATE TABLE IF NOT EXISTS watchlist (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  url TEXT,
  url_norm TEXT,
  kind TEXT,
  added_by TEXT,
  added_at TEXT NOT NULL,
  queued_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  resolved_at TEXT,
  resolved_by TEXT,
  note TEXT
)`;

// `queued_at` is what the order is actually taken on, and it starts life equal
// to `added_at`. Keeping them separate is what lets `skip` send something to
// the back of the queue without lying about when it was added -- the list can
// still say "added 3 weeks ago" next to an item you bumped this evening.

let schemaReady = false;

export async function ensureWatchSchema(env) {
  if (schemaReady) return;
  await env.DB.prepare(SCHEMA).run();
  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS watchlist_status_queued ON watchlist (status, queued_at)`,
  ).run();
  // The dedup lookup is by normalized link, so it needs its own index -- without
  // one every paste scans the table.
  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS watchlist_url_norm ON watchlist (url_norm)`,
  ).run();
  schemaReady = true;
}

// No "watching" state. A film is watched in one sitting, so an in-progress
// status was one nobody would ever set -- it only added a button whose
// meaning you had to stop and think about.
export const WATCH_STATUSES = ["queued", "watched", "dropped"];

// --- adding ----------------------------------------------------------------

// Strip the tracking junk and the protocol so the same link pasted from a phone
// and from a desktop dedups against itself. Dropping the query wholesale would
// break YouTube, where `?v=` IS the identity, so only known-noisy keys go.
const JUNK_PARAMS = /^(utm_|fbclid$|gclid$|si$|ref$|ref_src$|feature$|_branch)/i;

export function normalizeUrl(raw) {
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  for (const k of [...u.searchParams.keys()]) {
    if (JUNK_PARAMS.test(k)) u.searchParams.delete(k);
  }
  u.hash = "";
  const host = u.host.replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  const qs = u.searchParams.toString();
  return `${host}${path}${qs ? `?${qs}` : ""}`;
}

export function firstUrl(text) {
  const m = (text || "").match(/https?:\/\/[^\s<>()\[\]"']+/i);
  return m ? m[0].replace(/[.,;:!?]+$/, "") : null;
}

// Pull a human title out of a pasted page. One subrequest, and a failure is not
// an error -- the link still goes in the queue under its host, which is better
// than refusing the add because a site was slow or blocked the fetch.
const TITLE_TRIM = [
  / - YouTube$/i,
  / \| Rotten Tomatoes$/i,
  / - IMDb$/i,
  / \u2014 Letterboxd$/i,
  / \| Letterboxd$/i,
  / \| Netflix.*$/i,
  / - Watch on Max$/i,
  / \| Disney\+$/i,
  / on Apple TV$/i,
  / \| Prime Video$/i,
];

export function cleanTitle(raw) {
  let t = (raw || "").replace(/\s+/g, " ").trim();
  for (const re of TITLE_TRIM) t = t.replace(re, "").trim();
  return t.slice(0, 200);
}

// IMDb serves bots a 202 with an EMPTY body -- not a 403, so `res.ok` is true
// and a naive scrape looks like a page with no title. Since IMDb is the main
// thing actually pasted into #watchlist, falling back to the hostname made the
// queue read "imdb.com, imdb.com, imdb.com", which is useless.
//
// Wikidata resolves an IMDb id to a title with no API key and no signup
// (property P345 is the IMDb id), including titles released this year. Only the
// id goes out -- nothing about the household.
export function imdbIdFromUrl(url) {
  const m = (url || "").match(/imdb\.com\/title\/(tt\d+)/i);
  return m ? m[1] : null;
}

export async function titleFromImdb(id, fetchImpl = fetch) {
  if (!/^tt\d+$/.test(id || "")) return null; // also keeps the query injection-free
  const query =
    `SELECT ?label ?year WHERE { ?item wdt:P345 "${id}". ?item rdfs:label ?label. ` +
    `FILTER(LANG(?label)='en') OPTIONAL { ?item wdt:P577 ?d. BIND(YEAR(?d) AS ?year) } } LIMIT 1`;
  try {
    const res = await fetchImpl(
      "https://query.wikidata.org/sparql?query=" + encodeURIComponent(query),
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "watchlist-bot",
        },
      },
    );
    if (!res.ok) return null;
    const b = (await res.json())?.results?.bindings?.[0];
    if (!b?.label?.value) return null;
    const year = b.year?.value;
    return cleanTitle(year ? `${b.label.value} (${year})` : b.label.value);
  } catch {
    return null;
  }
}

// TMDB maps an IMDb id exactly, which is the whole point of using it: no title
// guesswork, and it knows unreleased titles. Wikidata does not -- it has nothing
// for tt1255953 or tt18382850 -- which is why this goes first when a key exists.
//
// Two key formats are in circulation. A v4 read access token is a JWT and goes
// in the Authorization header; a v3 key is a short hex string and goes in the
// query. Sending a v4 token as ?api_key= fails, so sniff rather than guess.
export async function titleFromTmdb(id, key, fetchImpl = fetch) {
  if (!/^tt\d+$/.test(id || "") || !key) return null;
  const isJwt = /^ey[\w-]*\./.test(key);
  const base = `https://api.themoviedb.org/3/find/${id}?external_source=imdb_id`;
  try {
    const res = await fetchImpl(isJwt ? base : `${base}&api_key=${encodeURIComponent(key)}`, {
      headers: {
        Accept: "application/json",
        ...(isJwt ? { Authorization: `Bearer ${key}` } : {}),
      },
    });
    if (!res.ok) return null;
    const j = await res.json();
    // A film has `title`/`release_date`; a series has `name`/`first_air_date`.
    const hit =
      j?.movie_results?.[0] ||
      j?.tv_results?.[0] ||
      j?.tv_episode_results?.[0] ||
      null;
    if (!hit) return null;
    const name = hit.title || hit.name;
    if (!name) return null;
    const date = hit.release_date || hit.first_air_date || hit.air_date || "";
    const year = /^(\d{4})/.exec(date)?.[1];
    return cleanTitle(year ? `${name} (${year})` : name);
  } catch {
    return null;
  }
}

export async function titleFromUrl(url, fetchImpl = fetch, opts = {}) {
  const imdb = imdbIdFromUrl(url);
  if (imdb) {
    // TMDB first: it is the only source that actually knows every id.
    if (opts.tmdbKey) {
      const byTmdb = await titleFromTmdb(imdb, opts.tmdbKey, fetchImpl);
      if (byTmdb) return byTmdb;
    }
    const byId = await titleFromImdb(imdb, fetchImpl);
    if (byId) return byId;
    // fall through: a title Wikidata has not got yet is still worth a scrape
  }
  try {
    const res = await fetchImpl(url, {
      headers: {
        // A generic client name on purpose: nothing about the household goes
        // out with this request.
        "User-Agent": "Mozilla/5.0 (compatible; watchlist-bot)",
        Accept: "text/html,application/xhtml+xml",
      },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 200000);
    const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const tt = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const raw = og?.[1] || tt?.[1];
    if (!raw) return null;
    const decoded = raw
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&apos;|&rsquo;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&nbsp;/g, " ");
    const cleaned = cleanTitle(decoded);
    return cleaned || null;
  } catch {
    return null;
  }
}

export function hostLabel(url) {
  const n = normalizeUrl(url);
  if (!n) return null;
  return n.split("/")[0];
}

// "imdb.com" is a useless thing to call a film. When a title cannot be resolved,
// keep the IMDb id instead: it still identifies the thing, it survives a retry,
// and it is obvious to a human that it needs fixing. Wikidata's P345 coverage
// has real holes -- it had nothing for tt1255953 or tt18382850 -- and IMDb
// itself serves bots a 202 with an empty body, so a failure here is normal
// rather than exceptional.
export function fallbackTitle(url) {
  return imdbIdFromUrl(url) || hostLabel(url) || null;
}

// A title that is really a placeholder, so a later sync can have another go.
// Wikidata gains entries over time, so a retry is not futile.
export function isUnresolvedTitle(title, url) {
  const t = String(title || "").trim();
  if (!t) return true;
  if (/^tt\d+$/.test(t)) return true;
  return !!url && t === hostLabel(url);
}

// Add one item. Returns { added, row, duplicate } -- `duplicate` is the row it
// matched, so the caller can say "already in the queue, added 3 weeks ago by
// Kristal" instead of silently doing nothing.
export async function addWatch(env, { title, url, kind, addedBy, note, now }) {
  await ensureWatchSchema(env);
  const at = (now || new Date()).toISOString();
  const norm = normalizeUrl(url);
  const clean = cleanTitle(title) || fallbackTitle(url);
  if (!clean) return { added: false, row: null, duplicate: null, reason: "no title" };

  // Dedup on the normalized link where there is one, else on the title. An
  // ALREADY-WATCHED item still counts as a duplicate: re-adding something you
  // finished is almost always a mistake, and saying so is more useful than
  // quietly queueing it twice.
  const dup = norm
    ? await env.DB.prepare(`SELECT * FROM watchlist WHERE url_norm = ? LIMIT 1`)
        .bind(norm)
        .first()
    : await env.DB.prepare(`SELECT * FROM watchlist WHERE LOWER(title) = ? LIMIT 1`)
        .bind(clean.toLowerCase())
        .first();
  if (dup) return { added: false, row: dup, duplicate: dup };

  const row = {
    id: crypto.randomUUID(),
    title: clean,
    url: url || null,
    url_norm: norm,
    kind: kind || null,
    added_by: addedBy || null,
    added_at: at,
    queued_at: at,
    status: "queued",
    resolved_at: null,
    resolved_by: null,
    note: note || null,
  };
  await env.DB.prepare(
    `INSERT INTO watchlist (id,title,url,url_norm,kind,added_by,added_at,queued_at,status,note)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      row.id, row.title, row.url, row.url_norm, row.kind,
      row.added_by, row.added_at, row.queued_at, row.status, row.note,
    )
    .run();
  return { added: true, row, duplicate: null };
}

// --- reading ---------------------------------------------------------------

export async function listWatch(env, { status = "queued", limit = 50 } = {}) {
  await ensureWatchSchema(env);
  const q =
    status === "all"
      ? env.DB.prepare(`SELECT * FROM watchlist ORDER BY queued_at ASC LIMIT ?`).bind(limit)
      : env.DB.prepare(
          `SELECT * FROM watchlist WHERE status = ? ORDER BY queued_at ASC LIMIT ?`,
        ).bind(status, limit);
  const { results } = await q.all();
  return results || [];
}

// Pull one at random out of the queue. The point of a FIFO is that there is
// always a top, but the top is sometimes a documentary on a Friday night --
// this is the escape hatch, and unlike `skip` it does not change the queue at
// all, so passing on the random pick costs nothing. RANDOM() in SQL rather
// than fetching and choosing in JS, so a long queue costs one row, not all.
export async function randomWatch(env) {
  await ensureWatchSchema(env);
  return env.DB.prepare(
    `SELECT * FROM watchlist WHERE status = 'queued' ORDER BY RANDOM() LIMIT 1`,
  ).first();
}

export async function watchCounts(env) {
  await ensureWatchSchema(env);
  const { results } = await env.DB.prepare(
    `SELECT status, COUNT(*) AS n FROM watchlist GROUP BY status`,
  ).all();
  const out = { queued: 0, watched: 0, dropped: 0 };
  for (const r of results || []) out[r.status] = r.n;
  return out;
}

export async function getWatch(env, id) {
  await ensureWatchSchema(env);
  return env.DB.prepare(`SELECT * FROM watchlist WHERE id = ? LIMIT 1`).bind(id).first();
}

// --- changing state ---------------------------------------------------------

export async function setWatchStatus(env, id, status, by, now) {
  if (!WATCH_STATUSES.includes(status)) throw new Error(`bad status: ${status}`);
  await ensureWatchSchema(env);
  const at = (now || new Date()).toISOString();
  // Going BACK to queued clears the resolution, so a mis-click doesn't leave a
  // "watched by Alex" stamp on something sitting in the queue.
  const resolved = status === "queued" ? null : at;
  const who = resolved ? by || null : null;
  await env.DB.prepare(
    `UPDATE watchlist SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?`,
  )
    .bind(status, resolved, who, id)
    .run();
  return getWatch(env, id);
}

// Send an item to the BACK of the queue. Only `queued_at` moves -- `added_at`
// is left alone so the list can still show how long it has really been waiting,
// which is the whole point of a FIFO you are allowed to skip.
export async function skipWatch(env, id, now) {
  await ensureWatchSchema(env);
  await env.DB.prepare(`UPDATE watchlist SET queued_at = ? WHERE id = ? AND status = 'queued'`)
    .bind((now || new Date()).toISOString(), id)
    .run();
  return getWatch(env, id);
}

export async function removeWatch(env, id) {
  await ensureWatchSchema(env);
  await env.DB.prepare(`DELETE FROM watchlist WHERE id = ?`).bind(id).run();
}

// --- rendering ---------------------------------------------------------------

export function waitedLabel(addedAt, now = new Date()) {
  if (!addedAt) return "";
  const days = Math.floor((now - new Date(addedAt)) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days}d ago`;
  if (days < 60) return `${Math.floor(days / 7)}w ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

export const KIND_ICON = { movie: "\u{1f3ac}", show: "\u{1f4fa}", other: "\u{1f3b2}" };

export function renderWatchlist(rows, { counts, now = new Date(), limit = 15 } = {}) {
  if (!rows.length) {
    return (
      "\u{1f3ac} **Watchlist** \u2014 empty.\n" +
      "Add something with `/watch add`, or right-click a link \u2192 Apps \u2192 Add to watchlist."
    );
  }
  const shown = rows.slice(0, limit);
  const head =
    `\u{1f3ac} **Watchlist** \u2014 ${counts?.queued ?? rows.length} queued` +
    (counts?.watched ? ` \u00b7 ${counts.watched} watched` : "");
  const lines = shown.map((r, i) => {
    const icon = KIND_ICON[r.kind] || "\u2022";
    const name = r.url ? `[${r.title}](${r.url})` : r.title;
    const meta = [r.added_by, waitedLabel(r.added_at, now)].filter(Boolean).join(", ");
    const tail = meta ? ` \u2014 ${meta}` : "";
    return `\`${String(i + 1).padStart(2)}\` ${icon} ${name}${tail}`;
  });
  const more = rows.length > shown.length ? [`\n_+${rows.length - shown.length} more._`] : [];
  return [head, "", ...lines, ...more].join("\n");
}

// --- ingesting the channel ---------------------------------------------------
// Anything posted in #watchlist becomes a queue item on its own. A Worker holds
// no gateway connection, so this is a POLL over the REST API rather than an
// event: a cursor per channel, and `after=<last seen>` on each run.
//
// This needs Discord's privileged **Message Content** intent. Verified against
// the live bot rather than assumed: without it `GET /channels/{id}/messages`
// returns 200 with the authors and timestamps intact but every `content` blank,
// so the poll would run forever and find nothing. `syncWatchChannel` reports
// that case explicitly instead of looking like an empty channel.

const CURSOR_SCHEMA = `CREATE TABLE IF NOT EXISTS watch_sync (
  channel_id TEXT PRIMARY KEY,
  last_message_id TEXT,
  synced_at TEXT
)`;

export async function ensureCursorSchema(env) {
  await env.DB.prepare(CURSOR_SCHEMA).run();
}

export async function getCursor(env, channelId) {
  await ensureCursorSchema(env);
  const r = await env.DB.prepare(`SELECT * FROM watch_sync WHERE channel_id = ?`)
    .bind(channelId)
    .first();
  return r?.last_message_id || null;
}

export async function setCursor(env, channelId, messageId, now) {
  await ensureCursorSchema(env);
  await env.DB.prepare(
    `INSERT INTO watch_sync (channel_id,last_message_id,synced_at) VALUES (?,?,?)
     ON CONFLICT(channel_id) DO UPDATE SET last_message_id = excluded.last_message_id,
                                           synced_at = excluded.synced_at`,
  )
    .bind(channelId, messageId, (now || new Date()).toISOString())
    .run();
}

// Chatter that is plainly not a title. A LENGTH rule was the first attempt and
// it was wrong in both directions at once: it threw away `Up` and `It`, which
// are real films, while happily queueing `lol`. What separates the two is not
// length, so this is a stoplist plus a shape check.
const CHATTER = new Set([
  "ok", "okay", "k", "kk", "lol", "lmao", "lmfao", "haha", "hahaha", "hah", "heh",
  "yes", "yeah", "yep", "yup", "ya", "no", "nope", "nah", "same", "this", "that",
  "agreed", "agree", "nice", "wow", "omg", "damn", "true", "facts", "fr", "based",
  "thanks", "thank you", "ty", "thx", "+1", "idk", "maybe", "sure", "done", "seen",
  "watched", "watching", "soon", "yet", "ditto", "bump", "me too", "same here",
]);

// Emoji, punctuation and whitespace only -- a reaction typed as a message.
const NOT_WORDS = /^[^\p{L}\p{N}]+$/u;

// Normalize one line into a title, or null if it is not one. Strips list
// bullets so a pasted "- The Bear" reads as "The Bear".
export function titleLike(raw) {
  const t = String(raw || "")
    .trim()
    .replace(/^[-*\u2022]\s*/, "")
    .replace(/^\d+[.)]\s*/, "")
    .trim();
  if (!t) return null;
  if (NOT_WORDS.test(t)) return null;
  if (CHATTER.has(t.toLowerCase().replace(/[.!?]+$/, "").trim())) return null;
  // One character is far likelier to be a stray keystroke than a title, even
  // though `M` (1931) exists. Two is enough for `Up` and `It`.
  if (t.length < 2) return null;
  return t.slice(0, 200);
}

export function allUrls(text) {
  return [...String(text || "").matchAll(/https?:\/\/[^\s<>()\[\]"']+/gi)].map((m) =>
    m[0].replace(/[.,;:!?]+$/, ""),
  );
}

// Structural check: is this a message a PERSON posted as content? Bots are the
// Worker's own posts, which would compound every cycle; a reply is someone
// talking about an entry rather than adding one.
export function postedByPerson(msg) {
  if (!msg) return false;
  if (msg.author?.bot) return false;
  if (msg.message_reference) return false;
  if (msg.type !== 0 && msg.type !== 19) return false;
  return !!(msg.content || "").trim();
}

// One message can mean SEVERAL entries -- a few links at once, or a list of
// titles on separate lines. Taking only the first would quietly swallow the
// rest, which is worse than not reading the message at all, because it looks
// like it worked.
export function watchItemsFromMessage(msg) {
  if (!postedByPerson(msg)) return [];
  const text = (msg.content || "").trim();
  const urls = allUrls(text);

  if (urls.length > 1) {
    // Several links: one entry each, titles resolved per link later. Any prose
    // around them belongs to no single link, so it is dropped rather than
    // misattributed.
    return urls.map((u) => ({ url: u, title: null }));
  }
  if (urls.length === 1) {
    return [{ url: urls[0], title: titleLike(text.replace(urls[0], "").replace(/\s+/g, " ")) }];
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Treat a multi-line message as a LIST only when every line looks like a
  // title. Prose split per line would manufacture junk entries, so a line that
  // ends like a sentence, or runs long, means this is someone talking.
  const looksLikeList =
    lines.length > 1 && lines.every((l) => l.length <= 60 && !/[.!?]$/.test(l));
  if (looksLikeList) {
    const titles = lines.map(titleLike).filter(Boolean);
    if (titles.length) return titles.map((t) => ({ title: t, url: null }));
    return [];
  }
  // Several lines that are NOT a list is someone talking. Queueing the whole
  // thing as one title produced entries like "we should watch this. maybe next
  // week.", so this errs towards missing an entry over manufacturing junk --
  // a wrong entry has to be noticed and dropped, a missing one can be typed
  // again or added with /watch add.
  if (lines.length > 1) return [];

  const t = titleLike(text);
  return t ? [{ title: t, url: null }] : [];
}

// Kept as the single question the poll asks of a message.
export function ingestable(msg) {
  return watchItemsFromMessage(msg).length > 0;
}

// Snowflakes sort chronologically as integers but NOT as strings once they
// differ in length, so compare as BigInt. Getting this wrong would reorder the
// queue and, worse, move the cursor past messages that were never read.
export function snowflakeCmp(a, b) {
  const x = BigInt(a), y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export async function syncWatchChannel(env, opts = {}) {
  const {
    channelId = env.WATCHLIST_CHANNEL_ID,
    token = env.DISCORD_BOT_TOKEN,
    maxAdds = 12,
    maxTitleFetches = 8,
    fetchImpl = fetch,
    now,
  } = opts;
  const out = { channel: channelId, scanned: 0, added: 0, skipped: 0, duplicates: 0, items: [] };
  if (!channelId) return { ...out, error: "WATCHLIST_CHANNEL_ID is not set" };
  if (!token) return { ...out, error: "DISCORD_BOT_TOKEN is not set" };

  const cursor = await getCursor(env, channelId);
  // First ever run: remember where the channel is NOW and ingest nothing. A
  // silent import of the entire history is not what "add new posts" means, and
  // it could drop hundreds of rows in one go. History is a separate, explicit
  // backfill.
  const base = `https://discord.com/api/v10/channels/${channelId}/messages`;
  const url = cursor ? `${base}?after=${cursor}&limit=100` : `${base}?limit=1`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bot ${token}` } });
  if (!res.ok) {
    return { ...out, error: `discord ${res.status}: ${(await res.text()).slice(0, 200)}` };
  }
  const msgs = await res.json();
  if (!cursor) {
    if (msgs.length) await setCursor(env, channelId, msgs[0].id, now);
    return { ...out, initialized: true, cursorSetTo: msgs[0]?.id || null };
  }
  // Retry unresolved titles BEFORE the quiet-channel return below. Hanging this
  // off new arrivals was the wrong way round: a title fails to resolve and then
  // nothing new is posted for days, which is exactly when the retry is wanted
  // and exactly when it would never have run.
  try {
    out.retitled = (await retryTitles(env, { fetchImpl, limit: 3 })).fixed;
  } catch {
    out.retitled = [];
  }

  if (!msgs.length) return out;

  // Always sort ascending ourselves and advance the cursor only as far as we
  // actually processed. Discord's ordering under `after` is not something to
  // rely on, and a cursor that runs ahead of the reading loses messages
  // silently -- the one failure this poll must not have.
  const ordered = [...msgs].sort((a, b) => snowflakeCmp(a.id, b.id));
  const humans = ordered.filter((m) => !m.author?.bot);
  // Counted separately from `scanned` and used as the ONLY trigger for
  // re-sticking the panel. The panel is itself a new message with a fresh
  // snowflake, so reacting to all traffic would make each repost trigger the
  // next one: a repost every cycle, forever, with the channel scrolling itself.
  out.newFromPeople = humans.length;
  if (humans.length && humans.every((m) => !(m.content || "").trim())) {
    return {
      ...out,
      scanned: ordered.length,
      error:
        "Message Content intent is off: Discord returned these messages with empty content. " +
        "Enable it under Bot -> Privileged Gateway Intents in the Discord developer portal.",
    };
  }

  let titleFetches = 0;
  let lastProcessed = cursor;
  for (const m of ordered) {
    if (out.added >= maxAdds) break; // leave the rest for the next run
    out.scanned++;
    lastProcessed = m.id;
    const parsed = watchItemsFromMessage(m);
    if (!parsed.length) {
      out.skipped++;
      continue;
    }
    const who = m.author?.global_name || m.author?.username || null;
    for (const item of parsed) {
      let title = item.title;
      if (!title && item.url && titleFetches < maxTitleFetches) {
        titleFetches++;
        title = (await titleFromUrl(item.url, fetchImpl, { tmdbKey: env.TMDB_API_KEY })) || "";
      }
      if (!title) title = fallbackTitle(item.url);
      if (!title) {
        out.skipped++;
        continue;
      }
      const r = await addWatch(env, {
        title, url: item.url, addedBy: who,
        now: m.timestamp ? new Date(m.timestamp) : now,
      });
      if (r.added) {
        out.added++;
        out.items.push({ id: r.row.id, title: r.row.title, by: who });
      } else if (r.duplicate) {
        out.duplicates++;
      } else {
        out.skipped++;
      }
    }
  }
  await setCursor(env, channelId, lastProcessed, now);
  out.cursor = lastProcessed;
  // Someone posted, so the panel is no longer at the bottom. Best-effort: the
  // ingest has already succeeded and must not be reported as failed because a
  // cosmetic repost did not land.
  if (out.newFromPeople && opts.restick !== false) {
    const r = await restickPanel(env, { channelId, token, fetchImpl, now }).catch((e) => ({
      error: e?.message || String(e),
    }));
    out.panel = r?.error ? { error: r.error } : { messageId: r?.messageId };
  }
  // `more` means we hit maxAdds with messages still unread; the next run picks
  // up from the cursor, so nothing is lost -- it just arrives a cycle later.
  out.more = out.added >= maxAdds && ordered.length > out.scanned;
  return out;
}

// Walk BACKWARDS through the channel's history. Explicit and separate from the
// forward poll on purpose: importing the past is a one-off decision with a very
// different blast radius from "queue what gets posted from now on".
export async function backfillWatchChannel(env, opts = {}) {
  const {
    channelId = env.WATCHLIST_CHANNEL_ID,
    token = env.DISCORD_BOT_TOKEN,
    limit = 100,
    maxTitleFetches = 10,
    fetchImpl = fetch,
  } = opts;
  const out = { channel: channelId, scanned: 0, added: 0, duplicates: 0, skipped: 0, items: [] };
  if (!channelId || !token) return { ...out, error: "channel id or bot token missing" };

  let before = null;
  let titleFetches = 0;
  const base = `https://discord.com/api/v10/channels/${channelId}/messages`;
  while (out.scanned < limit) {
    const page = Math.min(100, limit - out.scanned);
    const u = `${base}?limit=${page}${before ? `&before=${before}` : ""}`;
    const res = await fetchImpl(u, { headers: { Authorization: `Bot ${token}` } });
    if (!res.ok) return { ...out, error: `discord ${res.status}` };
    const msgs = await res.json();
    if (!msgs.length) break;
    // Newest-first from Discord; oldest-first into the queue so the resulting
    // order matches the order things were actually posted.
    for (const m of [...msgs].sort((a, b) => snowflakeCmp(a.id, b.id))) {
      out.scanned++;
      const parsed = watchItemsFromMessage(m);
      if (!parsed.length) {
        out.skipped++;
        continue;
      }
      for (const item of parsed) {
        let title = item.title;
        if (!title && item.url && titleFetches < maxTitleFetches) {
          titleFetches++;
          title = (await titleFromUrl(item.url, fetchImpl, { tmdbKey: env.TMDB_API_KEY })) || "";
        }
        if (!title) title = fallbackTitle(item.url);
        if (!title) {
          out.skipped++;
          continue;
        }
        const r = await addWatch(env, {
          title, url: item.url,
          addedBy: m.author?.global_name || m.author?.username || null,
          now: m.timestamp ? new Date(m.timestamp) : undefined,
        });
        if (r.added) {
          out.added++;
          out.items.push({ title: r.row.title });
        } else if (r.duplicate) out.duplicates++;
        else out.skipped++;
      }
    }
    before = msgs[msgs.length - 1].id;
    if (msgs.length < page) break;
  }
  return out;
}

// --- the pinned panel --------------------------------------------------------
// A message the bot posts and pins in #watchlist, carrying the buttons. Discord
// components on a bot message never expire -- they are keyed by `custom_id`, not
// by an interaction token -- so a pinned panel keeps working indefinitely, with
// no cron and nothing to refresh. Clicking one arrives at the same interactions
// endpoint as a slash command.
//
// Replies to these are EPHEMERAL: the channel is where links get pasted, and
// filling it with the bot answering itself would bury the thing it is for.

const PANEL_SCHEMA = `CREATE TABLE IF NOT EXISTS watch_panel (
  channel_id TEXT PRIMARY KEY,
  message_id TEXT,
  posted_at TEXT
)`;

export async function ensurePanelSchema(env) {
  await env.DB.prepare(PANEL_SCHEMA).run();
}

export async function getPanelId(env, channelId) {
  await ensurePanelSchema(env);
  const r = await env.DB.prepare(`SELECT message_id FROM watch_panel WHERE channel_id = ?`)
    .bind(channelId)
    .first();
  return r?.message_id || null;
}

export async function setPanelId(env, channelId, messageId, now) {
  await ensurePanelSchema(env);
  await env.DB.prepare(
    `INSERT INTO watch_panel (channel_id,message_id,posted_at) VALUES (?,?,?)
     ON CONFLICT(channel_id) DO UPDATE SET message_id = excluded.message_id,
                                           posted_at = excluded.posted_at`,
  )
    .bind(channelId, messageId, (now || new Date()).toISOString())
    .run();
}

// Repost the panel so it is the LAST message in the channel, sitting directly
// above the text field, then delete the previous copy. Discord has no
// Slack-style composer button -- an app can only place itself in the chat
// input, the two context menus, or an Activity -- so a message that keeps
// moving to the bottom is the nearest thing there is.
//
// Deleting comes AFTER posting, and deletes the bot's OWN message, which needs
// no Manage Messages (pinning did, which is why the pin failed). Posting first
// means a failed delete leaves a duplicate rather than no panel at all.
export async function restickPanel(env, opts = {}) {
  const {
    channelId = env.WATCHLIST_CHANNEL_ID,
    token = env.DISCORD_BOT_TOKEN,
    fetchImpl = fetch,
    now,
    // Extra message ids to remove alongside the tracked one. Only needed to
    // clear up panels posted before the sticky bookkeeping existed.
    alsoRemove = [],
  } = opts;
  if (!channelId || !token) return { error: "channel id or bot token missing" };
  const auth = { Authorization: `Bot ${token}` };
  const prev = await getPanelId(env, channelId);

  const post = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(panelPayload()),
  });
  if (!post.ok) {
    return { error: `panel post ${post.status}: ${(await post.text()).slice(0, 200)}` };
  }
  const msg = await post.json();
  await setPanelId(env, channelId, msg.id, now);

  const kill = async (id) => {
    const del = await fetchImpl(
      `https://discord.com/api/v10/channels/${channelId}/messages/${id}`,
      { method: "DELETE", headers: auth },
    ).catch(() => null);
    // 404 means someone already removed it by hand -- the desired state, not a
    // failure.
    return !!del && (del.ok || del.status === 404);
  };
  let removedPrevious = false;
  if (prev) removedPrevious = await kill(prev);
  const alsoRemoved = [];
  for (const id of alsoRemove) {
    if (id && id !== prev && id !== msg.id && (await kill(id))) alsoRemoved.push(id);
  }
  return { messageId: msg.id, removedPrevious, previous: prev, alsoRemoved };
}

// SUPPRESS_NOTIFICATIONS (1 << 12). The panel is reposted every time someone
// adds something, and without this each repost pings everyone in the channel --
// a notification for a message that says nothing new. Discord calls this a
// silent message; it still appears normally, it just does not notify.
export const SILENT = 4096;

export function panelPayload() {
  return {
    flags: SILENT,
    content:
      "\u{1f3ac} **Watchlist**\n" +
      "Paste a link or type a title in here and it joins the queue on its own.",
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: "What's next", emoji: { name: "\u25b6\ufe0f" }, custom_id: "w:panel:next" },
          { type: 2, style: 2, label: "Surprise me", emoji: { name: "\u{1f3b2}" }, custom_id: "w:panel:random" },
          { type: 2, style: 1, label: "Show the queue", emoji: { name: "\u{1f4cb}" }, custom_id: "w:panel:list" },
        ],
      },
    ],
  };
}

// Take the panel down and post nothing in its place.
export async function removePanel(env, opts = {}) {
  const {
    channelId = env.WATCHLIST_CHANNEL_ID,
    token = env.DISCORD_BOT_TOKEN,
    fetchImpl = fetch,
    alsoRemove = [],
  } = opts;
  const auth = { Authorization: `Bot ${token}` };
  const prev = await getPanelId(env, channelId);
  const removed = [];
  for (const id of [...new Set([prev, ...alsoRemove].filter(Boolean))]) {
    const del = await fetchImpl(
      `https://discord.com/api/v10/channels/${channelId}/messages/${id}`,
      { method: "DELETE", headers: auth },
    ).catch(() => null);
    if (del && (del.ok || del.status === 404)) removed.push(id);
  }
  await setPanelId(env, channelId, null);
  return { removed };
}

// --- Letterboxd export -------------------------------------------------------
// Letterboxd's API is request-only, and they say plainly they are "not granting
// access for ... private or personal projects" or "LLM or GPT-related use" --
// a two-person household watchlist is both, so there is no API path here and
// applying would waste everyone's time.
//
// What they DO support is CSV import, straight to your watchlist, to a list, or
// to your account as diary entries. And the format matches on `imdbID`, which
// is already what gets pulled out of the links people paste, so nothing has to
// be matched by title guesswork.
//
// Their escaping is NOT RFC 4180: the docs say to escape a quote inside a quoted
// string "by prefixing them with a backslash", not by doubling it. Writing this
// the usual way produces a file that imports subtly wrong.
export function csvCell(value) {
  const v = value == null ? "" : String(value);
  if (!/[",\n\r]/.test(v)) return v;
  return `"${v.replace(/"/g, '\\"')}"`;
}

// Titles are stored as "Digger (2026)" because that is what reads well in
// Discord. Letterboxd matches better with the year in its own column, so split
// it back out -- and only when it really is a trailing 4-digit year.
export function splitTitleYear(title) {
  const m = String(title || "").match(/^(.*?)\s*\((\d{4})\)\s*$/);
  if (!m) return { title: String(title || "").trim(), year: null };
  return { title: m[1].trim(), year: m[2] };
}

// `kind` decides which of Letterboxd's three importers the file is for:
//   watchlist -> things still queued, no dates
//   diary     -> things watched, with the date they were marked done
export function letterboxdCsv(rows, { kind = "watchlist" } = {}) {
  const diary = kind === "diary";
  const header = diary
    ? ["imdbID", "Title", "Year", "WatchedDate"]
    : ["imdbID", "Title", "Year"];
  const lines = [header.join(",")];
  for (const r of rows) {
    const { title, year } = splitTitleYear(r.title);
    const imdb = imdbIdFromUrl(r.url) || "";
    // A row with neither an id nor a title cannot be matched by Letterboxd, so
    // it would import as a silent no-op. Leave it out rather than pad the file.
    if (!imdb && !title) continue;
    const cells = [csvCell(imdb), csvCell(title), csvCell(year || "")];
    if (diary) cells.push(csvCell((r.resolved_at || r.added_at || "").slice(0, 10)));
    lines.push(cells.join(","));
  }
  // Trailing newline: some importers drop a final row without one.
  return lines.join("\n") + "\n";
}

// Have another go at rows whose title never resolved. Capped hard: each row is
// one or two subrequests and a Worker invocation gets 50, so this must never be
// the thing that blows the budget -- and an IMDb row costs TWO, since it tries
// Wikidata and then falls through to a page scrape, so the real ceiling is 2x
// this cap. Runs on sync, which is every 5 minutes, so
// even a cap of 3 clears a backlog quickly.
export async function retryTitles(env, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const limit = opts.limit ?? 3;
  await ensureWatchSchema(env);
  const rows = (
    await env.DB.prepare(
      `SELECT id, title, url FROM watchlist
       WHERE url IS NOT NULL AND status = 'queued'
       ORDER BY queued_at LIMIT 40`,
    ).all()
  ).results || [];
  const stale = rows.filter((r) => isUnresolvedTitle(r.title, r.url)).slice(0, limit);
  const fixed = [];
  for (const r of stale) {
    let got = null;
    try {
      got = await titleFromUrl(r.url, fetchImpl, { tmdbKey: env.TMDB_API_KEY });
    } catch {
      got = null;
    }
    // Only write a title that is actually better than what is there.
    if (got && !isUnresolvedTitle(got, r.url) && got !== r.title) {
      await env.DB.prepare("UPDATE watchlist SET title = ? WHERE id = ?").bind(got, r.id).run();
      fixed.push({ id: r.id, was: r.title, now: got });
    }
  }
  return { checked: stale.length, fixed };
}

// --- discovery ---------------------------------------------------------------
// Top-rated films over a year range, for browsing rather than for the queue.
// Rated, not "popular": TMDB's popularity score tracks recent page views, so it
// answers "what is being talked about this week", which is the opposite of what
// you want when hunting for something you missed.
//
// vote_count floor matters as much as the sort. Without it the top of a
// by-rating list is obscure titles with eleven perfect votes.
export async function topRated(env, opts = {}) {
  const key = env.TMDB_API_KEY;
  if (!key) return { error: "no TMDB_API_KEY" };
  const fetchImpl = opts.fetchImpl || fetch;
  const from = opts.from ?? 2022;
  const to = opts.to ?? 2026;
  const minVotes = opts.minVotes ?? 800;
  const pages = opts.pages ?? 3;
  const isJwt = /^ey[\w-]*\./.test(key);

  const seen = new Map();
  for (let year = from; year <= to; year += 1) {
    for (let page = 1; page <= pages; page += 1) {
      const u =
        "https://api.themoviedb.org/3/discover/movie" +
        `?primary_release_year=${year}&sort_by=vote_average.desc` +
        `&vote_count.gte=${minVotes}&include_adult=false&language=en-US&page=${page}` +
        (isJwt ? "" : `&api_key=${encodeURIComponent(key)}`);
      let res;
      try {
        res = await fetchImpl(u, {
          headers: {
            Accept: "application/json",
            ...(isJwt ? { Authorization: `Bearer ${key}` } : {}),
          },
        });
      } catch {
        break;
      }
      if (!res.ok) break;
      const j = await res.json();
      for (const m of j?.results || []) {
        if (!m?.title) continue;
        seen.set(m.id, {
          title: m.title,
          year: (m.release_date || "").slice(0, 4),
          score: m.vote_average,
          votes: m.vote_count,
        });
      }
      if ((j?.results || []).length < 20) break;
    }
  }

  // Mark what is already known, so the list answers "what did I miss" rather
  // than just "what is good". Matched on normalised title, since discover does
  // not return IMDb ids and fetching them per film would be 100 subrequests.
  await ensureWatchSchema(env);
  const mine = (await env.DB.prepare("SELECT title, status FROM watchlist").all()).results || [];
  const norm = (t) =>
    String(t || "")
      .toLowerCase()
      .replace(/\s*\(\d{4}\)\s*$/, "")
      .replace(/[^a-z0-9]+/g, "");
  const have = new Map(mine.map((r) => [norm(r.title), r.status]));

  const rows = [...seen.values()]
    .sort((a, b) => b.score - a.score || b.votes - a.votes)
    .slice(0, opts.limit ?? 100)
    .map((r) => ({ ...r, have: have.get(norm(r.title)) || null }));
  return { count: rows.length, rows };
}
