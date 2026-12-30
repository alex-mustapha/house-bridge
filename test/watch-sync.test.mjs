import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ingestable, snowflakeCmp } from "../src/watchlist.js";

function d1() {
  const db = new DatabaseSync(":memory:");
  return {
    prepare(sql) {
      let args = [];
      const api = {
        bind: (...a) => ((args = a), api),
        run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
        first: async () => db.prepare(sql).get(...args) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
      };
      return api;
    },
  };
}
async function freshEnv(extra = {}) {
  const mod = await import("../src/watchlist.js?t=" + Math.random());
  const env = { DB: d1(), DISCORD_BOT_TOKEN: "tok", WATCHLIST_CHANNEL_ID: "chan", ...extra };
  await mod.ensureWatchSchema(env);
  await mod.ensureCursorSchema(env);
  return { env, mod };
}

// Discord snowflakes as a real channel produces them: 19 digits, ascending.
const snow = (n) => String(1519871786014085200n + BigInt(n));
const msg = (n, content, over = {}) => ({
  id: snow(n),
  content,
  type: 0,
  timestamp: new Date(Date.UTC(2026, 11, 1 + n, 12)).toISOString(),
  author: { username: "alex", global_name: "Alex", bot: false },
  ...over,
});

// A fake Discord that serves a fixed channel and records what was asked for.
function fakeDiscord(messages, { pageOrder = "newest-first" } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      if (!url.includes("/messages")) {
        // a title fetch
        return { ok: true, text: async () => "<title>Fetched Title - IMDb</title>" };
      }
      const u = new URL(url);
      const after = u.searchParams.get("after");
      const before = u.searchParams.get("before");
      const limit = +(u.searchParams.get("limit") || 50);
      let out = [...messages];
      if (after) out = out.filter((m) => snowflakeCmp(m.id, after) > 0);
      if (before) out = out.filter((m) => snowflakeCmp(m.id, before) < 0);
      out.sort((a, b) => snowflakeCmp(b.id, a.id)); // Discord: newest first
      out = out.slice(0, limit);
      if (pageOrder === "oldest-first") out.reverse();
      return { ok: true, json: async () => out };
    },
  };
}

// --- what counts as an entry ------------------------------------------------

test("a person's post with a link is ingestable", () => {
  assert.equal(ingestable(msg(1, "https://ex.com/film")), true);
});

test("the bot's own posts are never ingested", () => {
  // Otherwise the queue the bot posts would be re-ingested as entries,
  // compounding every cycle.
  assert.equal(ingestable(msg(1, "the queue", { author: { username: "bot", bot: true } })), false);
});

test("a reply is chatter, not an entry", () => {
  assert.equal(
    ingestable(msg(1, "yeah that was great", { message_reference: { message_id: snow(0) } })),
    false,
  );
});

test("joins, pins and other system messages are not entries", () => {
  assert.equal(ingestable(msg(1, "Alex pinned a message", { type: 6 })), false);
});

test("a bare reaction-word is not a title, but a short link is", () => {
  assert.equal(ingestable(msg(1, "ok")), false);
  assert.equal(ingestable(msg(1, "")), false);
  assert.equal(ingestable(msg(1, "https://a.co/x")), true);
  assert.equal(ingestable(msg(1, "Sinners")), true);
});

// --- snowflake ordering -----------------------------------------------------

test("snowflakes compare numerically, not as strings", () => {
  // The bug this prevents: "9..." > "10..." as strings, which would reorder the
  // queue and -- far worse -- move the cursor past unread messages.
  assert.equal(snowflakeCmp("9999999999999999999", "10000000000000000000"), -1);
  assert.equal(snowflakeCmp(snow(5), snow(4)), 1);
  assert.equal(snowflakeCmp(snow(4), snow(4)), 0);
});

// --- the poll ---------------------------------------------------------------

test("the first run marks the spot and ingests nothing", async () => {
  // Silently importing a whole channel's history is not what "queue new posts"
  // means, and could drop hundreds of rows at once.
  const { env, mod } = await freshEnv();
  const api = fakeDiscord([msg(1, "https://a.co/1"), msg(2, "https://a.co/2")]);
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.initialized, true);
  assert.equal(r.added, 0);
  assert.equal(await mod.listWatch(env).then((x) => x.length), 0);
  assert.equal(await mod.getCursor(env, "chan"), snow(2), "cursor sits at the newest message");
});

test("posts after the cursor are queued, oldest first", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([msg(3, "Third"), msg(1, "First"), msg(2, "Second")]);
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.added, 3);
  assert.deepEqual((await mod.listWatch(env)).map((x) => x.title), ["First", "Second", "Third"]);
});

test("the cursor advances so the next run does not re-add the same posts", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([msg(1, "Alien"), msg(2, "Barbie")]);
  await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  const second = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(second.added, 0);
  assert.equal(second.scanned, 0);
  assert.equal((await mod.listWatch(env)).length, 2);
});

test("a run capped by maxAdds leaves the cursor on the last message it READ", async () => {
  // The failure this guards is the nasty one: advancing the cursor to the
  // newest message while only having processed the first few would silently
  // drop everything in between, with nothing to show it happened.
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord(Array.from({ length: 10 }, (_, i) => msg(i + 1, "Film " + (i + 1))));
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch, maxAdds: 4 });
  assert.equal(r.added, 4);
  assert.equal(await mod.getCursor(env, "chan"), snow(4), "cursor stops where reading stopped");

  const r2 = await mod.syncWatchChannel(env, { fetchImpl: api.fetch, maxAdds: 4 });
  assert.equal(r2.added, 4);
  const r3 = await mod.syncWatchChannel(env, { fetchImpl: api.fetch, maxAdds: 4 });
  assert.equal(r3.added, 2);
  assert.deepEqual(
    (await mod.listWatch(env)).map((x) => x.title),
    Array.from({ length: 10 }, (_, i) => "Film " + (i + 1)),
    "all ten arrive across the runs, in order, none lost",
  );
});

test("ordering does not depend on the order Discord happens to return", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([msg(1, "Alien"), msg(2, "Barbie"), msg(3, "Casino")], { pageOrder: "oldest-first" });
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.added, 3);
  assert.deepEqual((await mod.listWatch(env)).map((x) => x.title), ["Alien", "Barbie", "Casino"]);
});

test("a bare link gets its title fetched; typed text wins over the page title", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([
    msg(1, "https://ex.com/a"),
    msg(2, "Sinners https://ex.com/b"),
  ]);
  await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  const titles = (await mod.listWatch(env)).map((x) => x.title);
  assert.deepEqual(titles, ["Fetched Title", "Sinners"]);
});

test("the empty-content case is reported, not mistaken for a quiet channel", async () => {
  // Without the Message Content intent Discord returns 200 and real messages
  // with every `content` blank. Reported as "nothing new" this would look like
  // a working poll forever.
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([msg(1, ""), msg(2, "")]);
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.match(r.error || "", /Message Content intent is off/);
  assert.equal(r.added, 0);
});

test("a Discord error is surfaced and the cursor is left alone", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(7));
  const broken = async () => ({ ok: false, status: 403, text: async () => "Missing Access" });
  const r = await mod.syncWatchChannel(env, { fetchImpl: broken });
  assert.match(r.error, /403/);
  assert.equal(await mod.getCursor(env, "chan"), snow(7), "a failed read must not skip messages");
});

test("a missing channel id is reported rather than silently doing nothing", async () => {
  const { env, mod } = await freshEnv({ WATCHLIST_CHANNEL_ID: "" });
  const r = await mod.syncWatchChannel(env, { fetchImpl: async () => { throw new Error("nope"); } });
  assert.match(r.error, /WATCHLIST_CHANNEL_ID/);
});

test("the same link posted twice in the channel is queued once", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([
    msg(1, "Sinners https://letterboxd.com/film/sinners/"),
    msg(2, "https://www.letterboxd.com/film/sinners?utm_source=ios"),
  ]);
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.added, 1);
  assert.equal(r.duplicates, 1);
});

// --- backfill ---------------------------------------------------------------

test("backfill walks history and queues it in the order it was posted", async () => {
  const { env, mod } = await freshEnv();
  const api = fakeDiscord(Array.from({ length: 5 }, (_, i) => msg(i + 1, "Film " + (i + 1))));
  const r = await mod.backfillWatchChannel(env, { fetchImpl: api.fetch, limit: 5 });
  assert.equal(r.added, 5);
  assert.deepEqual(
    (await mod.listWatch(env)).map((x) => x.title),
    ["Film 1", "Film 2", "Film 3", "Film 4", "Film 5"],
  );
});

test("backfill does not disturb the forward cursor", async () => {
  // Backfill reaching backwards must not make the poll skip forward, or
  // importing history would cost you the next few posts.
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(3));
  const api = fakeDiscord(Array.from({ length: 5 }, (_, i) => msg(i + 1, "F" + (i + 1))));
  await mod.backfillWatchChannel(env, { fetchImpl: api.fetch, limit: 5 });
  assert.equal(await mod.getCursor(env, "chan"), snow(3));
});

// --- what one message means -------------------------------------------------
// The first version of this used a LENGTH rule, which was wrong in both
// directions at once: it discarded `Up` and `It`, which are real films, and
// queued `lol`. Length is not what separates a title from chatter.

import { titleLike, watchItemsFromMessage, allUrls } from "../src/watchlist.js";

test("short real titles survive", () => {
  for (const t of ["Up", "It", "Her", "Us", "Coco", "Sinners"]) {
    assert.equal(titleLike(t), t, t);
  }
});

test("chatter is rejected however long it is", () => {
  for (const t of ["ok", "lol", "haha", "yeah", "nope", "same", "+1", "thanks", "watched", "me too"]) {
    assert.equal(titleLike(t), null, t);
  }
});

test("a reaction typed as a message is not a title", () => {
  for (const t of ["\u{1f44d}", "!!!", "...", "   ", "\u2764\ufe0f\u2764\ufe0f"]) {
    assert.equal(titleLike(t), null, JSON.stringify(t));
  }
});

test("list bullets are stripped off a pasted title", () => {
  assert.equal(titleLike("- The Bear"), "The Bear");
  assert.equal(titleLike("* Shogun"), "Shogun");
  assert.equal(titleLike("1. Ripley"), "Ripley");
  assert.equal(titleLike("\u2022 Dune"), "Dune");
});

test("a plain typed title becomes one entry", () => {
  const items = watchItemsFromMessage(msg(1, "Severance season 2"));
  assert.deepEqual(items, [{ title: "Severance season 2", url: null }]);
});

test("a list of titles on separate lines becomes one entry each", () => {
  // Taking only the first would silently swallow the rest -- worse than not
  // reading the message, because it looks like it worked.
  const items = watchItemsFromMessage(msg(1, "The Bear\nShogun\nRipley"));
  assert.deepEqual(items.map((i) => i.title), ["The Bear", "Shogun", "Ripley"]);
});

test("prose across lines is NOT split into entries", () => {
  // The guard against manufacturing junk from someone just talking.
  const items = watchItemsFromMessage(msg(1, "we should watch this.\nmaybe next week."));
  assert.equal(items.length, 0);
});

test("several links in one message become one entry each", () => {
  const items = watchItemsFromMessage(msg(1, "https://a.co/1 and https://b.co/2"));
  assert.deepEqual(items.map((i) => i.url), ["https://a.co/1", "https://b.co/2"]);
});

test("a link with a typed title keeps the typed title", () => {
  const items = watchItemsFromMessage(msg(1, "Sinners https://letterboxd.com/film/sinners/"));
  assert.deepEqual(items, [{ url: "https://letterboxd.com/film/sinners/", title: "Sinners" }]);
});

test("a link with only chatter around it resolves from the page, not the chatter", () => {
  const items = watchItemsFromMessage(msg(1, "omg https://a.co/x"));
  assert.deepEqual(items, [{ url: "https://a.co/x", title: null }]);
});

test("allUrls finds every link, not just the first", () => {
  assert.deepEqual(allUrls("a https://x.co/1, b https://y.co/2."), ["https://x.co/1", "https://y.co/2"]);
});

test("a multi-title message queues every title through the poll", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([msg(1, "The Bear\nShogun"), msg(2, "Ripley")]);
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.added, 3);
  assert.deepEqual((await mod.listWatch(env)).map((x) => x.title), ["The Bear", "Shogun", "Ripley"]);
});

test("a typed title needs no network call at all", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscord([msg(1, "Sinners")]);
  await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(api.calls.filter((c) => !c.includes("/messages")).length, 0);
  assert.equal((await mod.listWatch(env))[0].title, "Sinners");
});

// --- the sticky panel -------------------------------------------------------
// Discord has no composer button, so the panel keeps moving to the bottom of
// the channel instead. The trap: the panel is ITSELF a new message with a fresh
// snowflake, so a repost triggered by "any new traffic" would trigger the next
// repost, every cycle, forever -- the channel would scroll itself.

function fakeDiscordRW(messages, { postFails = false, deleteFails = false } = {}) {
  const calls = [];
  let nextId = 9000;
  const api = {
    calls,
    messages,
    fetch: async (url, init = {}) => {
      const method = init.method || "GET";
      calls.push(method + " " + url);
      if (method === "POST" && url.endsWith("/messages")) {
        if (postFails) return { ok: false, status: 500, text: async () => "boom" };
        const m = {
          id: String(1519871786014085200n + BigInt(nextId++)),
          content: "panel",
          type: 0,
          author: { username: "bot", bot: true },
        };
        messages.push(m);
        return { ok: true, json: async () => m };
      }
      if (method === "DELETE") {
        if (deleteFails) return { ok: false, status: 403 };
        const id = url.split("/").pop();
        const i = messages.findIndex((m) => m.id === id);
        if (i >= 0) messages.splice(i, 1);
        return { ok: true, status: 204 };
      }
      if (url.includes("/messages")) {
        const u = new URL(url);
        const after = u.searchParams.get("after");
        let out = [...messages];
        if (after) out = out.filter((m) => snowflakeCmp(m.id, after) > 0);
        out.sort((a, b) => snowflakeCmp(b.id, a.id));
        return { ok: true, json: async () => out.slice(0, +(u.searchParams.get("limit") || 50)) };
      }
      return { ok: true, text: async () => "<title>T - IMDb</title>" };
    },
  };
  return api;
}

test("a human post moves the panel to the bottom", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscordRW([msg(1, "Sinners")]);
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.added, 1);
  assert.ok(r.panel?.messageId, "the panel was reposted");
  assert.equal(await mod.getPanelId(env, "chan"), r.panel.messageId);
});

test("the panel's own repost does NOT trigger another repost", async () => {
  // The loop guard. Without it each cycle reposts because the last cycle's
  // panel looks like new traffic, and the channel scrolls itself forever.
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscordRW([msg(1, "Sinners")]);
  await mod.syncWatchChannel(env, { fetchImpl: api.fetch });

  const before = api.calls.filter((c) => c.startsWith("POST")).length;
  const quiet = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(quiet.newFromPeople, 0, "the bot's own panel is not people posting");
  assert.equal(quiet.panel, undefined, "no repost on a cycle with no human posts");
  assert.equal(
    api.calls.filter((c) => c.startsWith("POST")).length,
    before,
    "no further panel posts",
  );
});

test("chatter still moves the panel, even though it queues nothing", async () => {
  // The panel's job is to sit above the composer. Someone saying "lol" pushes
  // it up even though it is not an entry, so it has to come back down.
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscordRW([msg(1, "lol")]);
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.added, 0);
  assert.equal(r.newFromPeople, 1);
  assert.ok(r.panel?.messageId, "still re-stuck");
});

test("the previous panel is removed so only one is ever live", async () => {
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscordRW([msg(1, "Sinners")]);
  const first = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  api.messages.push(msg(50, "Another One"));
  const second = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.ok(second.panel?.messageId);
  assert.notEqual(second.panel.messageId, first.panel.messageId);
  const panels = api.messages.filter((m) => m.author?.bot);
  assert.equal(panels.length, 1, "exactly one panel left in the channel");
});

test("posting the panel comes before deleting the old one", async () => {
  // Order matters: if the delete ran first and the post then failed, the
  // channel would be left with no panel at all. This way the worst case is a
  // visible duplicate.
  const { env, mod } = await freshEnv();
  await mod.setPanelId(env, "chan", "111");
  const api = fakeDiscordRW([]);
  await mod.restickPanel(env, { channelId: "chan", token: "t", fetchImpl: api.fetch });
  const postAt = api.calls.findIndex((c) => c.startsWith("POST"));
  const delAt = api.calls.findIndex((c) => c.startsWith("DELETE"));
  assert.ok(postAt >= 0 && delAt >= 0);
  assert.ok(postAt < delAt, "post first, then delete");
});

test("a failed delete leaves the new panel in place rather than erroring", async () => {
  const { env, mod } = await freshEnv();
  await mod.setPanelId(env, "chan", "111");
  const api = fakeDiscordRW([], { deleteFails: true });
  const r = await mod.restickPanel(env, { channelId: "chan", token: "t", fetchImpl: api.fetch });
  assert.ok(r.messageId, "the new panel still posted");
  assert.equal(r.removedPrevious, false);
  assert.equal(r.error, undefined);
});

test("a panel that someone deleted by hand is not treated as a failure", async () => {
  const { env, mod } = await freshEnv();
  await mod.setPanelId(env, "chan", "gone");
  const api = {
    fetch: async (url, init = {}) => {
      if ((init.method || "GET") === "DELETE") return { ok: false, status: 404 };
      return { ok: true, json: async () => ({ id: "new1" }) };
    },
  };
  const r = await mod.restickPanel(env, { channelId: "chan", token: "t", fetchImpl: api.fetch });
  assert.equal(r.removedPrevious, true, "404 means already gone, which is the desired state");
});

test("a failed panel post does not sink the ingest", async () => {
  // The items are already queued by then; a cosmetic repost failing must not
  // report the sync as broken.
  const { env, mod } = await freshEnv();
  await mod.setCursor(env, "chan", snow(0));
  const api = fakeDiscordRW([msg(1, "Sinners")], { postFails: true });
  const r = await mod.syncWatchChannel(env, { fetchImpl: api.fetch });
  assert.equal(r.added, 1, "the entry still landed");
  assert.equal(r.error, undefined, "the sync itself did not fail");
  assert.match(r.panel.error, /500/);
});

// --- the repost must not notify ---------------------------------------------

import { panelPayload as panelPayloadFlagCheck, SILENT } from "../src/watchlist.js";

test("the panel is posted silently", async () => {
  // It is reposted every time anything is added, so without this each repost
  // pings the channel with a message that says nothing new.
  assert.equal(SILENT, 1 << 12, "SUPPRESS_NOTIFICATIONS");
  assert.equal(panelPayloadFlagCheck().flags & SILENT, SILENT);
});

test("the silent flag survives the trip to Discord", async () => {
  // The flag lives on panelPayload, and restickPanel JSON-stringifies that
  // whole object as the body -- a refactor that rebuilt the body field by field
  // would drop it silently, and the only symptom would be notifications coming
  // back.
  const { env, mod } = await freshEnv();
  let body = null;
  const api = async (url, init = {}) => {
    if ((init.method || "GET") === "POST") {
      body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ id: "m1" }) };
    }
    return { ok: true, status: 204 };
  };
  await mod.restickPanel(env, { channelId: "chan", token: "t", fetchImpl: api });
  assert.ok(body, "nothing was posted");
  assert.equal(body.flags & (1 << 12), 1 << 12, "posted without the silent flag");
});

test("unresolved titles are retried even when the channel is quiet", async () => {
  // The first version of this hung the retry off new arrivals, which is exactly
  // backwards: a title fails, then nobody posts for days, and the retry never
  // runs during the whole period it is wanted.
  const { env, mod } = await freshEnv();
  await mod.addWatch(env, {
    title: "tt1255953",
    url: "https://www.imdb.com/title/tt1255953/",
    now: new Date(),
  });
  await mod.setCursor(env, "chan", "9999999999999999999");

  const api = async (url) => {
    if (String(url).includes("/messages")) return { ok: true, json: async () => [] };
    return {
      ok: true,
      status: 200,
      json: async () => ({ results: { bindings: [] } }),
      text: async () => '<meta property="og:title" content="Incendies (2010)">',
    };
  };
  const out = await mod.syncWatchChannel(env, {
    channelId: "chan",
    token: "t",
    fetchImpl: api,
  });

  assert.equal(out.scanned, 0, "channel should be quiet");
  assert.deepEqual(
    (out.retitled || []).map((r) => r.now),
    ["Incendies (2010)"],
  );
});
