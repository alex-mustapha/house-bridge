// Standalone watchlist page. Deliberately its own file and its own route: the
// chore widget is a different thing for a different purpose, and nothing here
// should ever end up inside widgetpage.js (which is one giant template literal
// and punishes edits).
//
// Read is keyless, like /widget and /dashboard -- a list of films gives nothing
// away. The action buttons only render when the caller passed a matching key,
// so a bare link is safe to leave open on a tablet.

import { KIND_ICON, waitedLabel } from "./watchlist.js";

const esc = (s) =>
  String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const STYLE = [
  ":root{color-scheme:dark}",
  "*{box-sizing:border-box}",
  "body{margin:0;padding:20px 16px 40px;background:#15161a;color:#e9e9ee;",
  "font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}",
  "h1{font-size:19px;margin:0 0 2px;letter-spacing:-.2px}",
  ".sub{color:#8a8d98;font-size:13px;margin-bottom:18px}",
  ".row{display:flex;gap:12px;align-items:flex-start;padding:13px 14px;margin-bottom:8px;",
  "background:#1e1f25;border-radius:12px;border:1px solid #2a2c34}",
  ".row.top{border-color:#3d6ef5;background:#1b2130}",
  ".pos{color:#6e7280;font-variant-numeric:tabular-nums;font-size:13px;min-width:20px;padding-top:2px}",
  ".main{flex:1;min-width:0}",
  ".t{font-weight:600;display:block;color:#e9e9ee;text-decoration:none;word-break:break-word}",
  ".t:hover{text-decoration:underline}",
  ".m{color:#8a8d98;font-size:12.5px;margin-top:3px}",
  ".acts{display:flex;gap:6px;margin-top:10px;flex-wrap:wrap}",
  "button{font:inherit;font-size:13px;padding:6px 11px;border-radius:8px;border:1px solid #343743;",
  "background:#262932;color:#d6d8e0;cursor:pointer}",
  "button:hover{background:#2f323d}",
  "button.go{background:#2a4a8f;border-color:#3d6ef5;color:#fff}",
  "button[disabled]{opacity:.45;cursor:default}",
  ".empty{color:#8a8d98;padding:28px 4px;text-align:center}",
  ".done .t{color:#7e8290;text-decoration:line-through}",
  ".tabs{display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap}",
  ".tabs a{font-size:13px;padding:5px 11px;border-radius:999px;background:#1e1f25;",
  "border:1px solid #2a2c34;color:#a9acb8;text-decoration:none}",
  ".tabs a.on{background:#2a4a8f;border-color:#3d6ef5;color:#fff}",
  "#flash{position:fixed;left:50%;transform:translateX(-50%);bottom:18px;background:#2a2c34;",
  "border:1px solid #3d4150;padding:9px 15px;border-radius:10px;font-size:13.5px;opacity:0;",
  "transition:opacity .18s;pointer-events:none}",
  "#flash.show{opacity:1}",
].join("");

const TABS = [
  ["queued", "Queue"],
  ["watching", "Watching"],
  ["watched", "Watched"],
  ["dropped", "Dropped"],
];

export function renderWatchPage(rows, { status = "queued", counts = {}, key = "" } = {}) {
  const now = new Date();
  const qs = (st) => "/watchlist?show=" + st + (key ? "&key=" + encodeURIComponent(key) : "");
  const tabs = TABS.map(
    (t) =>
      '<a href="' + esc(qs(t[0])) + '"' + (t[0] === status ? ' class="on"' : "") + ">" +
      esc(t[1]) + (counts[t[0]] ? " " + counts[t[0]] : "") + "</a>",
  ).join("");

  const body = !rows.length
    ? '<div class="empty">Nothing here.<br><span style="font-size:13px">' +
      "Add with /watch add in Discord, or right-click a link there.</span></div>"
    : rows
        .map((r, i) => {
          const icon = KIND_ICON[r.kind] || "\u{1f3ac}";
          const name = r.url
            ? '<a class="t" href="' + esc(r.url) + '" target="_blank" rel="noopener noreferrer">' +
              esc(r.title) + "</a>"
            : '<span class="t">' + esc(r.title) + "</span>";
          const bits = [r.added_by, waitedLabel(r.added_at, now)].filter(Boolean).join(" \u00b7 ");
          // Buttons only exist when a key was supplied -- see the file header.
          const acts =
            key && status === "queued"
              ? '<div class="acts">' +
                '<button class="go" data-id="' + esc(r.id) + '" data-to="watching">Watching</button>' +
                '<button data-id="' + esc(r.id) + '" data-to="watched">Watched</button>' +
                '<button data-id="' + esc(r.id) + '" data-to="skip">Not tonight</button>' +
                '<button data-id="' + esc(r.id) + '" data-to="dropped">Drop</button>' +
                "</div>"
              : "";
          const cls =
            "row" + (i === 0 && status === "queued" ? " top" : "") +
            (r.status === "watched" || r.status === "dropped" ? " done" : "");
          return (
            '<div class="' + cls + '" id="i' + esc(r.id) + '">' +
            '<span class="pos">' + (i + 1) + "</span>" +
            '<span class="main">' + icon + " " + name +
            (bits ? '<div class="m">' + esc(bits) + "</div>" : "") +
            acts + "</span></div>"
          );
        })
        .join("");

  const sub =
    status === "queued"
      ? "Oldest first \u2014 take from the top."
      : TABS.find((t) => t[0] === status)?.[1] || "";

  // The inline script uses string concatenation rather than template literals
  // on purpose: this whole page is itself built inside one, and a stray
  // backtick in here would break the script while still serving a 200.
  const script = [
    "var K=" + JSON.stringify(key) + ";",
    "function flash(m){var f=document.getElementById('flash');f.textContent=m;",
    "f.classList.add('show');setTimeout(function(){f.classList.remove('show')},1600)}",
    "document.addEventListener('click',function(e){",
    "var b=e.target.closest('button[data-id]');if(!b)return;",
    "var id=b.dataset.id,to=b.dataset.to;",
    "Array.prototype.forEach.call(document.querySelectorAll('button'),function(x){x.disabled=true});",
    "fetch('/watchlist/act?key='+encodeURIComponent(K),{method:'POST',",
    "headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,to:to})})",
    ".then(function(r){if(!r.ok)throw new Error(r.status);return r.json()})",
    ".then(function(){location.reload()})",
    ".catch(function(err){flash('Failed: '+err.message);",
    "Array.prototype.forEach.call(document.querySelectorAll('button'),function(x){x.disabled=false})});",
    "});",
  ].join("");

  return (
    "<!doctype html><html><head><meta charset=utf-8>" +
    '<meta name=viewport content="width=device-width,initial-scale=1">' +
    "<title>Watchlist</title><style>" + STYLE + "</style></head><body>" +
    "<h1>\u{1f3ac} Watchlist</h1>" +
    '<div class="sub">' + esc(sub) + "</div>" +
    '<div class="tabs">' + tabs + "</div>" +
    body +
    '<div id="flash"></div>' +
    "<script>" + script + "<\/script>" +
    "</body></html>"
  );
}
