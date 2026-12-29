/* app.js: Samaritan's page. One WebSocket (`connect`) brings the state, the limits and the selected agent: its screen's changes, drawn as a chat by chat.js (only the turns that changed), or is the terminal itself;
 * the turns listed on the right, a click scrolls to one; the plan limits as Ovis draws them (chips in the
 * sidebar's footer, every limit in a popover); the model each agent runs, and a way to switch it; themes
 * (system, light, dark, eye care) and languages (中文, English, Español) in a settings popover; the
 * sidebar folds to a column of agent marks. */
"use strict";
const $ = (id) => document.getElementById(id);
const T = (k, v) => window.i18n.t(k, v);
const store = {
  get: (k, d) => { try { return localStorage.getItem("samaritan." + k) ?? localStorage.getItem("gallifrey." + k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("samaritan." + k, v); } catch { /* private mode */ } },
};

const S = {
  state: null, usage: null, usageError: null, usageAt: 0, usageBusy: false,
  selected: null, filter: "all", query: "", connected: false,
  view: new Map(), open: new Map(), text: null, stick: true,
  turns: [], turnsHtml: "", activeTurn: -1,
  listHtml: "", miniHtml: "", lastSig: "", toastTimer: 0,
  folded: new Set(JSON.parse(store.get("folded", "[]"))),
  lines: Math.min(2000, Math.max(0, Number(store.get("lines", 400)) || 0)),
  /** the model each terminal runs: { model, effort, id } as last read (screen, or Claude's transcript) */
  models: new Map(), transcript: new Map(),
  /** each agent's recorded answers (their Markdown): { tag, src } */
  sources: new Map(),
  /** each conversation as its agent recorded it: { record, prompts, turns, base } (chat.js, compose); and the turn a click waits for */
  hist: new Map(), goto: null,
  /** what is written to each agent and not sent yet */
  drafts: new Map(),
  /** the message on its way to each agent: { text, said }, `said`: how many turns had it already */
  sending: new Map(),
  /** the chats seen lately, drawn: { nodes, text, turns }, so going back to one shows it at once */
  chats: new Map(),
  /** each terminal's screen as text, as last sent (some before they are opened) */
  screens: new Map(), notes: new Map(),
  brief: store.get("brief", "off") === "on",
  /** whose each plan is ({ claude: "…" }): asked for only while they are to be shown, and never stored */
  accounts: {}, showAccounts: store.get("accounts", "off") === "on",
};
const FILTERS = ["all", "working", "blocked", "idle", "done", "finished"];
const STATUS_KEYS = ["working", "idle", "done", "blocked", "error", "shell", "finished"];
const status = (st) => (STATUS_KEYS.includes(st) ? T("st." + st) : st);
const blockKind = (k) => (["permission", "question", "auth"].includes(k) ? T("bk." + k) : null);
// as Ovis names and marks the providers (src/lib/usage.ts)
const PROVIDER_NAME = { claude: "Claude", codex: "Codex", cursor: "Cursor", copilot: "GitHub Copilot", grok: "Grok", antigravity: "Antigravity", opencode: "OpenCode" };
const PROVIDER_MARK = { claude: "claude", codex: "codex", cursor: "cursor", copilot: "copilot", grok: "grok", antigravity: "agy", opencode: "opencode" };
const AGENT_PROVIDER = { claude: "claude", codex: "codex", opencode: "opencode", agy: "antigravity", cursor: "cursor", copilot: "copilot", grok: "grok" };
const WINDOW_SHORT = { session: "5h", day: "1d", week: "7d", month: "30d" };
const WINDOW_ORDER = { session: 0, day: 1, week: 2, month: 3 };
const HIGH_PERCENT = 80;
const NAME_LABELS = ["samaritan.name", "gallifrey.name", "lamb.name", "hc-agents.name"];

// ---- helpers ----
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const shortPath = (p) => String(p ?? "").replace(/^\/home\/[^/]+/, "~").replace(/^\/Users\/[^/]+/, "~");
function age(ms) {
  if (ms == null || ms < 0) return "";
  const m = Math.floor(ms / 60_000); if (m < 1) return T("age.now");
  if (m < 60) return T("age.m", { n: m });
  const h = Math.floor(m / 60);
  return h < 24 ? T("age.h", { n: h }) : T("age.d", { n: Math.floor(h / 24) });
}
/** the time until a reset; null when unknown or past (Ovis's formatResetIn) */
function resetIn(at, now = Date.now()) {
  if (!at) return null;
  const m = Math.ceil((Date.parse(at) - now) / 60_000);
  if (!Number.isFinite(m) || m <= 0) return null;
  if (m < 60) return T("time.m", { m });
  const h = Math.floor(m / 60);
  return h < 24 ? T("time.hm", { h, m: m % 60 }) : T("time.dh", { d: Math.floor(h / 24), h: h % 24 });
}
const pct = (v) => (v > 0 && v < 1 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`);
const left = (w) => Math.max(0, Math.round((100 - w.used_percent) * 10) / 10);
const stripMd = (s) => String(s ?? "").replace(/\*\*|__|`+/g, "").replace(/^\s*#+\s*/gm, "").replace(/\s+/g, " ").trim();
const stateOf = (t) => t.state === "finished" ? "finished" : (t.status?.state ?? "shell");
const cwdOf = (t) => t.foreground?.cwd || t.cwd;
const PATH_TITLE = /^(?:~(?=$|[\\/])|\/|[A-Za-z]:[\\/])/;
const folderName = (p) => String(p ?? "").split(/[\\/]+/).filter(Boolean).at(-1) ?? p;
const customName = (t) => NAME_LABELS.map((k) => t.labels?.[k]).find(Boolean) ?? "";
/** A row's title, as Ovis names a pane: a custom name, the agent's own title, else the terminal title tidied. */
function nameOf(t) {
  const custom = customName(t) || t.name;
  if (custom) return custom;
  if (t.status?.title?.trim()) return t.status.title.trim();
  let title = String(t.title ?? "").trim().replace(/^[^:@\s]+@[^:@\s]+:/, "").trim();
  if (t.agent?.id === "codex") { const at = title.lastIndexOf(" | "); if (at > 0 && title.slice(0, at).trim()) title = title.slice(0, at); }
  if (t.agent?.id === "opencode") title = title.replace(/^OC \| /, "");
  return (title && PATH_TITLE.test(title) ? folderName(title) : title) || t.argv?.join(" ") || t.address;
}

// ---- marks: Ovis's agent logos, one <symbol> each, drawn with <use> ----
(function buildMarks() {
  const marks = window.AGENT_MARKS ?? {};
  let defs = "";
  for (const [id, svg] of Object.entries(marks)) {
    const m = /^<svg([^>]*)>([\s\S]*)<\/svg>$/.exec(svg); if (!m) continue;
    const vb = /viewBox="([^"]+)"/.exec(m[1])?.[1] ?? "0 0 24 24";
    defs += `<symbol id="mk-${id}" viewBox="${vb}">${m[2]}</symbol>`;
  }
  $("mark-defs").innerHTML = defs;
})();
const hasMark = (id) => !!window.AGENT_MARKS?.[id];
function mark(id, title = "") {
  if (id && hasMark(id)) return `<svg class="mk"${title ? ` aria-label="${esc(title)}"` : ""}><use href="#mk-${esc(id)}"/></svg>`;
  return `<svg class="mk i"><use href="#i-term"/></svg>`;
}
const markOf = (t) => mark(t.agent?.id, t.agent?.name);

function toast(text, error = false) {
  const el = $("toast"); el.textContent = text; el.className = "toast show" + (error ? " error" : "");
  clearTimeout(S.toastTimer); S.toastTimer = setTimeout(() => { el.className = "toast"; }, error ? 7000 : 3000);
}
async function post(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || `${r.status} ${r.statusText}`);
  return data.result;
}
const termUrl = (action, address = S.selected) => `/api/terminal/${encodeURIComponent(address)}/${action}`;

// ---- a tooltip drawn as the panels are, for elements carrying data-tip (its title), data-tip-sub, data-tip-meta ----
(function tooltips() {
  const tip = $("tip"); let at = null, timer = 0;
  const hide = () => { clearTimeout(timer); at = null; tip.classList.remove("show"); };
  const show = (el) => {
    if (!el.isConnected) return;
    const { tip: title, tipSub: sub, tipMeta: meta } = el.dataset;
    tip.innerHTML = (title ? `<b>${esc(title)}</b>` : "") + (sub ? `<span class="sub">${esc(sub)}</span>` : "") + (meta ? `<span class="meta">${esc(meta)}</span>` : "");
    // beside the element: at its right, or at its left where the window ends
    const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight, left = r.right + 10 + w > innerWidth - 8;
    tip.style.left = `${left ? Math.max(8, r.left - 10 - w) : r.right + 10}px`;
    tip.style.top = `${Math.max(8, Math.min(innerHeight - h - 8, r.top + r.height / 2 - h / 2))}px`;
    tip.classList.toggle("left", left); tip.classList.add("show");
  };
  document.addEventListener("pointerover", (e) => {
    if (e.pointerType === "touch") return;
    const el = e.target.closest?.("[data-tip]");
    if (el === at) return;
    if (!el) { hide(); return; }
    // the first waits a moment, so that passing over the list shows nothing; the next ones follow at once
    clearTimeout(timer); at = el;
    if (tip.classList.contains("show")) show(el); else timer = setTimeout(() => show(el), 250);
  });
  document.addEventListener("pointerdown", () => { const el = at; hide(); at = el; }, true);
  document.addEventListener("scroll", hide, true);
  document.documentElement.addEventListener("pointerleave", hide);
})();

// ---- typing on a tablet or phone ----
/** no field here is a login: password managers and the browser's own filling are told so */
function noLogin(root) {
  for (const el of root.querySelectorAll("textarea, input:not([type=checkbox])"))
    for (const [k, v] of [["autocomplete", "off"], ["data-1p-ignore", "true"], ["data-lpignore", "true"], ["data-bwignore", "true"], ["data-form-type", "other"], ["data-protonpass-ignore", "true"]]) el.setAttribute(k, v);
}
noLogin(document);
/**
 * Chrome on iPad and iPhone listens on the document for what is done in any field, and puts a bar of passwords, cards
 * and addresses above the keyboard as soon as it hears of one; no attribute turns that off (its source:
 * components/autofill/ios/form_util/resources/form_handlers.ts). So those events end at the window, before the
 * document, and the field's own listeners are called from there. A listener for one of them on a field must be set
 * with addEventListener, not `oninput =`. A `select` opens no keyboard and is left alone.
 */
const IPAD = /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
(function quietFields() {
  if (!IPAD && !/iPhone|iPod/.test(navigator.userAgent)) return;
  const KINDS = ["focus", "blur", "change", "input", "keyup"], heard = new WeakMap();
  for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
    const add = proto.addEventListener, remove = proto.removeEventListener;
    proto.addEventListener = function (kind, fn, opts) {
      if (!KINDS.includes(kind) || !fn) return add.call(this, kind, fn, opts);
      if (!heard.has(this)) heard.set(this, []);
      const list = heard.get(this);
      if (!list.some((x) => x.kind === kind && x.fn === fn)) list.push({ kind, fn, once: !!opts?.once });
    };
    proto.removeEventListener = function (kind, fn, opts) {
      if (!KINDS.includes(kind)) return remove.call(this, kind, fn, opts);
      const list = heard.get(this) ?? [], i = list.findIndex((x) => x.kind === kind && x.fn === fn);
      if (i >= 0) list.splice(i, 1);
    };
  }
  for (const kind of KINDS) window.addEventListener(kind, (e) => {
    const el = e.target;
    if (!(el instanceof Element) || el.matches("select") || !el.closest("input, textarea, form")) return;
    e.stopImmediatePropagation();
    for (const x of [...(heard.get(el) ?? [])]) if (x.kind === kind) {
      if (x.once) el.removeEventListener(kind, x.fn);
      try { typeof x.fn === "function" ? x.fn.call(el, e) : x.fn.handleEvent(e); } catch (err) { console.error(err); }
    }
  }, true);
})();
/**
 * iPadOS lays its keyboard, or with a hardware keyboard a bar of shortcuts and passwords, over the page and does not
 * make the page smaller. So the page takes the height that is left; and where a bar is there that the browser does
 * not tell of, the composer goes up by the bar's height.
 */
(function keyboards() {
  const vv = window.visualViewport, app = document.querySelector(".app");
  if (!vv || !navigator.maxTouchPoints) return;
  const BAR = 64;
  let timer = 0;
  const fit = () => {
    if (vv.scale > 1.05) return;
    const at = document.activeElement, full = document.documentElement.clientHeight, lost = Math.round(full - vv.height);
    const typing = !!at?.matches("textarea, input:not([type=checkbox])"), hidden = typing && lost > 20;
    const height = hidden ? `${Math.round(vv.height)}px` : "", bar = IPAD && at === $("send-text") && !hidden ? `${BAR}px` : "";
    if (app.style.height === height && app.style.paddingBottom === bar) return;
    const view = $("viewport"), end = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
    app.style.height = height; app.style.paddingBottom = bar;
    // Safari had moved the page up to show the field
    if (hidden) window.scrollTo(0, 0);
    if (end) view.scrollTop = view.scrollHeight;
  };
  // the keyboard needs a moment to come up: until then it is not known whether there is one
  const soon = (ms) => { clearTimeout(timer); timer = setTimeout(fit, ms); };
  vv.addEventListener("resize", () => soon(60));
  document.addEventListener("focusin", () => soon(450));
  document.addEventListener("focusout", () => soon(150));
})();

// ---- theme and language: a settings popover in the sidebar's footer ----
const THEMES = ["auto", "light", "dark", "eye"];
const THEME_COLOR = { light: "#f6f6f3", dark: "#181818", eye: "#faf9f5" };
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
/** the terminals drawn lately, by address: { term, fit, box, drawn }; and the one on show */
const xterms = new Map();
let xterm = null;
function applyTheme() {
  const pick = document.documentElement.dataset.pick || "auto";
  const theme = pick === "auto" ? (darkQuery.matches ? "dark" : "light") : pick;
  document.documentElement.dataset.theme = theme;
  for (const x of xterms.values()) x.term.options.theme = xtermTheme();
  document.querySelector('meta[name="theme-color"]').content = THEME_COLOR[theme];
}
/** what sends a message: the one picked in this browser, else the server's (SAMARITAN_SEND_KEY) */
const APPLE = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const SEND_KEYS = { enter: "Enter", shift: "Shift+Enter", ctrl: APPLE ? "⌘+Enter" : "Ctrl+Enter" };
const sendKey = () => [store.get("sendKey", ""), S.state?.send_key].find((k) => Object.hasOwn(SEND_KEYS, k)) ?? "enter";
const sends = (e) => ({ enter: !e.shiftKey, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey })[sendKey()];
function renderSendKey() { const label = T(queues(current()) ? "compose.queue" : "compose.send", { key: SEND_KEYS[sendKey()] }); if ($("send").title !== label) { $("send").title = label; $("send").setAttribute("aria-label", label); } }
function renderSettings() {
  const pick = document.documentElement.dataset.pick || "auto";
  $("theme-opts").innerHTML = THEMES.map((id) => `<button class="opt${pick === id ? " on" : ""}" data-theme-pick="${id}"><span class="sw ${id}"></span>${esc(T("theme." + id))}</button>`).join("");
  $("chat-opts").innerHTML = [[false, "chat.full"], [true, "chat.brief"]].map(([on, key]) => `<button class="opt${S.brief === on ? " on" : ""}" data-brief="${on ? "on" : "off"}">${esc(T(key))}</button>`).join("");
  $("key-opts").innerHTML = Object.entries(SEND_KEYS).map(([id, label]) => `<button class="opt${sendKey() === id ? " on" : ""}" data-send-key="${id}">${esc(label)}</button>`).join("");
  $("key-note").textContent = T(sendKey() === "enter" ? "keys.enter" : "keys.other");
  $("lang-opts").innerHTML = [["zh", "CN", "中文"], ["en", "EN", "English"], ["es", "ES", "Español"]]
    .map(([id, code, name]) => `<button class="opt${window.i18n.lang === id ? " on" : ""}" data-lang="${id}"><span class="code">${code}</span>${name}</button>`).join("");
}
/** the name the page goes by: the one picked here, else the server's (SAMARITAN_NAME) */
const givenName = () => S.state?.name || "herdr-core-UI";
function renderName() {
  const name = store.get("name", "").trim() || givenName();
  $("brand-name").textContent = $("brand-name").title = $("welcome-name").textContent = document.title = name;
  $("name-input").placeholder = givenName();
}
$("name-input").value = store.get("name", "");
$("name-input").addEventListener("input", (e) => { store.set("name", e.target.value.trim()); renderName(); });
$("name-input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) openSettings(false); });
function openSettings(on) { $("settings-pop").hidden = !on; if (on) { openUsage(false); renderSettings(); } }
$("settings").onclick = (e) => { e.stopPropagation(); openSettings($("settings-pop").hidden); };
$("settings-pop").addEventListener("click", (e) => {
  const th = e.target.closest("[data-theme-pick]");
  if (th) { document.documentElement.dataset.pick = th.dataset.themePick; store.set("theme", th.dataset.themePick); applyTheme(); renderSettings(); return; }
  const brief = e.target.closest("[data-brief]");
  if (brief) { S.brief = brief.dataset.brief === "on"; store.set("brief", brief.dataset.brief); renderSettings(); draw(); return; }
  const key = e.target.closest("[data-send-key]");
  if (key) { store.set("sendKey", key.dataset.sendKey); renderSettings(); renderSendKey(); return; }
  const lang = e.target.closest("[data-lang]");
  if (lang && lang.dataset.lang !== window.i18n.lang) { window.i18n.setLang(lang.dataset.lang); relabel(); }
});
darkQuery.addEventListener("change", applyTheme);
applyTheme();

/** every word on the page again, in the language just picked */
function relabel() {
  window.i18n.applyI18n();
  renderSide(); renderSettings(); renderSendKey(); renderChips(); S.listHtml = ""; S.miniHtml = ""; renderList(); renderConn(); renderUsage(); renderHead(); showNote();
  window.hcChat.reset(); S.turnsHtml = ""; if (S.text != null) draw(); else renderTurns();
}

// ---- the sidebar, open or folded to its marks ----
const mini = () => document.documentElement.classList.contains("side-mini");
function renderSide() {
  const label = T(mini() ? "side.expand" : "side.collapse");
  $("side-toggle").title = label; $("side-toggle").setAttribute("aria-label", label);
  $("side-toggle").setAttribute("aria-expanded", String(!mini()));
}
$("side-toggle").onclick = () => {
  const on = document.documentElement.classList.toggle("side-mini");
  store.set("side", on ? "mini" : "open"); openUsage(false); openSettings(false); renderSide(); S.miniHtml = ""; renderList();
  requestAnimationFrame(() => setTimeout(fitMath, 200));
};

// ---- live state ----
/** the page's one connection, reopened when it breaks */
let live = null;
const tell = (m) => { if (live?.readyState !== 1) return false; live.send(JSON.stringify(m)); return true; };
function connect(ws) {
  live = ws;
  const up = () => { S.connected = true; renderConn(); ping(); recalled.then(() => { if (live === ws) { syncLink(); warmSoon(); } }); };
  const take = unpacker(ws); ws.onopen = up;
  if (ws.readyState === 1) up();
  for (const e of ws.early.splice(0)) take(e);
  ws.onmessage = take;
  ws.onclose = () => {
    if (live !== ws) return;
    // the server starts from nothing with the next one: it sends whole screens again
    S.connected = false; S.goto = null; for (const h of S.hist.values()) h.waits = false; link = null; bases.clear(); warming = null; renderConn();
    setTimeout(() => connect(window.openLive()), 700);
  };
}
/** the round trip to the server, in ms */
let rtt = 0;
const ping = () => { if (!document.hidden) tell({ ping: performance.now() }); };
setInterval(ping, 20_000);
/** The socket carries one deflate stream; in it `[kind u8][length u32 LE][payload]`, kind 0 JSON, 1 a terminal's bytes. */
function unpacker(ws) {
  const ds = new DecompressionStream("deflate-raw"), writer = ds.writable.getWriter(), reader = ds.readable.getReader(), text = new TextDecoder();
  let held = new Uint8Array(0);
  (async () => {
    for (;;) {
      const { value, done } = await reader.read(); if (done || live !== ws) return;
      if (held.length) { const both = new Uint8Array(held.length + value.length); both.set(held); both.set(value, held.length); held = both; } else held = value;
      let at = 0;
      while (held.length - at >= 5) {
        const size = new DataView(held.buffer, held.byteOffset + at + 1, 4).getUint32(0, true); if (held.length - at < 5 + size) break;
        const payload = held.slice(at + 5, at + 5 + size), kind = held[at]; at += 5 + size;
        try { if (kind === 1) onBytes(payload); else onMessage(JSON.parse(text.decode(payload))); } catch (e) { console.error(e); }
      }
      held = held.slice(at);
    }
  })().catch(() => ws.close());
  return (e) => { writer.write(new Uint8Array(e.data)).catch(() => ws.close()); };
}
function onMessage(m) {
  if (m.pong) { rtt = performance.now() - m.pong; return; }
  if (m.event === "state") {
    const was = current()?.state; S.state = m.data;
    // its program was killed, here or on another device: its panel closes. One that ended by itself stays to be read
    const t = current(); if (was === "live" && t?.state === "finished" && t.reason === "killed") select(null);
    onState(); keepState();
  }
  else if (m.event === "build") onBuild(m.data);
  else if (m.event === "usage") onUsage(m.data);
  else if (m.accounts) { if (S.showAccounts) { S.accounts = m.accounts; renderUsage(); } }
  else if (m.screen) onScreen(m);
  else if (m.older) onOlder(m);
  else if (link && m.n === link.n) {
    if (m.begin) link.begun = true;
    else if (m.ready) carryDraft();
    else if (m.lost) { const old = link; setTimeout(() => { if (link === old) { link = null; syncLink(); } }, 1000); }
  }
}
/** the list as last seen: a page opened again shows it before the server is even reached */
let keeping = 0;
function keepState() { keeping ||= setTimeout(() => { keeping = 0; store.set("last", JSON.stringify({ state: S.state, usage: S.usage })); }, 2000); }
/** The server holds another page than this one: sw.js fetches it, and this one gives way when nobody would notice. */
async function onBuild(build) {
  if (build === window.BUILD || sessionStorage.getItem("samaritan.renewed") === build) return;
  const worker = await navigator.serviceWorker?.getRegistration().catch(() => null);
  const renew = () => {
    if (editing || $("send-text").value || [...S.drafts.values()].some(Boolean) || !(document.hidden || performance.now() < 20_000)) return false;
    sessionStorage.setItem("samaritan.renewed", build);
    if (S.selected) sessionStorage.setItem("samaritan.place", JSON.stringify({ address: S.selected, view: S.view.get(S.selected) }));
    location.reload(); return true;
  };
  const ready = () => { if (!renew()) document.addEventListener("visibilitychange", renew); };
  if (!worker) return ready();
  navigator.serviceWorker.addEventListener("controllerchange", ready, { once: true });
  worker.update().catch(() => {});
}
function askAccounts() { if (S.showAccounts) tell({ accounts: true }); }
function onUsage(d) { askAccounts(); S.usage = d.usage; S.usageError = d.error; S.usageAt = Date.now(); renderUsage(); keepState(); }
setInterval(renderAges, 10_000);
setInterval(renderUsage, 30_000);

function sigOf(t) { return t ? `${t.address}|${t.turn}|${t.status?.state}|${t.status_ms}|${t.state}` : ""; }
function onState() {
  renderName(); renderSendKey(); renderConn(); renderChips(); renderList();
  if (S.selected && !S.state.terminals.some((t) => t.address === S.selected)) select(null);
  renderHead();
  // the selected agent moved (a new turn, a new status): read its screen now rather than at the next beat
  const t = current(), sig = sigOf(t);
  if (t && sig !== S.lastSig) { S.lastSig = sig; poke(); }
  warmSoon();
}

// ---- list ----
function matches(t) {
  const st = stateOf(t);
  if (S.filter === "finished") { if (st !== "finished") return false; }
  else if (st === "finished") return false;
  if (S.filter === "blocked" && st !== "blocked" && st !== "error") return false;
  if (!["all", "blocked", "finished"].includes(S.filter) && st !== S.filter) return false;
  const q = S.query.trim().toLowerCase();
  return !q || [nameOf(t), t.status?.msg, cwdOf(t), t.address, t.agent?.name, ...Object.values(t.labels ?? {})].join(" ").toLowerCase().includes(q);
}
const ATTENTION = { blocked: 0, error: 0, working: 1, idle: 2, done: 3, shell: 4, finished: 5 };
function rowHtml(t) {
  const st = stateOf(t), prog = t.status?.progress;
  const since = st === "finished" ? t.finished_ms : (t.status_ms ?? t.created_ms);
  const blocked = st === "blocked" || st === "error";
  const sub = blocked ? `${blockKind(t.status?.kind) ?? status(st)}${t.status?.msg ? ": " + stripMd(t.status.msg) : ""}` : "";
  return `<button class="row${S.selected === t.address ? " on" : ""}${st === "finished" ? " finished" : ""}" data-address="${esc(t.address)}" data-tip="${esc(nameOf(t))}" data-tip-sub="${esc(stripMd(t.status?.msg).slice(0, 600))}" data-tip-meta="${esc(`${t.address} · ${shortPath(cwdOf(t))}`)}">`
    + `<span class="l1"><span class="t">${esc(nameOf(t))}</span><span class="f">· ${esc(folderName(cwdOf(t)))}</span>`
    + `${prog != null && (st === "working" || blocked) ? `<span class="a">${esc(prog)}%</span>` : ""}${since ? `<span class="a" data-since="${esc(since)}"></span>` : ""}<i class="dot ${esc(st)}"></i></span>`
    + (sub ? `<span class="s blocked">${esc(sub.slice(0, 160))}</span>` : "") + `</button>`;
}
/** the terminals that pass the filter, by agent in the catalog's order, the ones needing attention first */
function grouped() {
  const groups = new Map();
  for (const t of S.state.terminals) {
    if (!matches(t)) continue;
    const key = t.agent?.id ?? "shell";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const out = [];
  for (const key of [...(S.state.catalog ?? []).map((a) => a.id), "shell"]) {
    const list = groups.get(key); if (!list) continue;
    list.sort((a, b) => (ATTENTION[stateOf(a)] - ATTENTION[stateOf(b)]) || ((b.status_ms ?? b.finished_ms ?? b.created_ms ?? 0) - (a.status_ms ?? a.finished_ms ?? a.created_ms ?? 0)));
    out.push([key, list]);
  }
  return out;
}
function renderList() {
  if (!S.state) return;
  const groups = grouped();
  let html = "", miniHtml = "";
  for (const [key, list] of groups) {
    const title = key === "shell" ? T("grp.shell") : list[0].agent.name;
    // a folded group still shows that something in it works or waits
    const busy = list.filter((t) => ["working", "blocked", "error"].includes(stateOf(t))).map((t) => `<i class="dot ${stateOf(t)}"></i>`).slice(0, 5).join("");
    const holds = list.some((t) => t.address === S.selected);
    html += `<div class="group${S.folded.has(key) ? " folded" : ""}${holds ? " holds" : ""}" data-group="${esc(key)}">`
      + `<button class="group-head" data-fold="${esc(key)}" aria-expanded="${!S.folded.has(key)}"><svg class="i chev"><use href="#i-chev"/></svg>${key === "shell" ? mark(null) : mark(key, title)}`
      + `<span class="gname">${esc(title)}</span><span class="gdots">${busy}</span><span class="gcount">${list.length}</span></button>`
      + `<div class="group-rows">${list.map(rowHtml).join("")}</div></div>`;
    if (miniHtml) miniHtml += "<hr>";
    miniHtml += list.map((t) => {
      const st = stateOf(t);
      return `<button class="mini-row${S.selected === t.address ? " on" : ""}${st === "finished" ? " finished" : ""}" data-address="${esc(t.address)}" aria-label="${esc(nameOf(t))}"`
        + ` data-tip="${esc(nameOf(t))}" data-tip-sub="${esc([title, status(st), folderName(cwdOf(t))].join(" · "))}">${markOf(t)}<i class="dot ${esc(st)}"></i></button>`;
    }).join("");
  }
  if (!html) html = `<div class="empty-list">${esc(T(S.state.terminals.length ? "list.none" : S.state.ok ? "list.empty" : "list.down"))}</div>`;
  // rebuilt only when something in it changed: hover and scroll stay put between events
  if (html !== S.listHtml) { S.listHtml = html; $("list").innerHTML = html; renderAges(); }
  if (miniHtml !== S.miniHtml) { S.miniHtml = miniHtml; $("mini-list").innerHTML = miniHtml; }
}
function toggleFold(key) {
  if (S.folded.has(key)) S.folded.delete(key); else S.folded.add(key);
  store.set("folded", JSON.stringify([...S.folded])); renderList();
}
$("fold-all").onclick = () => {
  const keys = [...document.querySelectorAll(".group[data-group]")].map((g) => g.dataset.group);
  const allFolded = keys.every((k) => S.folded.has(k));
  for (const k of keys) { if (allFolded) S.folded.delete(k); else S.folded.add(k); }
  store.set("folded", JSON.stringify([...S.folded])); renderList();
};
function renderConn() {
  const el = $("conn"), st = S.state;
  if (!S.connected) { el.className = "conn"; el.lastElementChild.textContent = T("sb.reconnecting"); return; }
  if (!st) return;
  if (!st.ok) { el.className = "conn bad"; el.lastElementChild.textContent = T("sb.down"); el.title = st.error || ""; return; }
  el.className = "conn ok"; el.lastElementChild.textContent = T("sb.connected"); el.title = "";
  const all = st.terminals, live = all.filter((t) => t.state === "live");
  const n = (s) => all.filter((t) => stateOf(t) === s).length;
  $("sb-core").textContent = `${st.core?.core?.name ?? "core"} › hc ${st.core?.version ?? "?"}`;
  $("sb-counts").textContent = [T("sb.online", { n: live.length }), n("working") ? T("sb.working", { n: n("working") }) : "", n("blocked") ? T("sb.waiting", { n: n("blocked") }) : ""].filter(Boolean).join(" · ");
}
function renderChips() {
  const all = S.state?.terminals ?? [];
  const count = (f) => all.filter((t) => { const st = stateOf(t); if (f === "finished") return st === "finished"; if (st === "finished") return false; if (f === "all") return true; if (f === "blocked") return st === "blocked" || st === "error"; return st === f; }).length;
  const html = FILTERS.map((id) => `<button class="chip ${id}${S.filter === id ? " on" : ""}${count(id) ? "" : " none"}" data-filter="${id}" aria-pressed="${S.filter === id}"><span>${esc(T("f." + id))}</span><b>${count(id)}</b></button>`).join("");
  if ($("chips").innerHTML !== html) $("chips").innerHTML = html;
}
function renderAges() { const now = Date.now(); for (const el of document.querySelectorAll("[data-since]")) el.textContent = age(now - Number(el.dataset.since)); }

// ---- detail ----
function current() { return S.state?.terminals.find((t) => t.address === S.selected) ?? null; }
const viewOf = (t) => S.view.get(t.address) ?? (t.agent ? "chat" : "term");
function select(address) {
  document.body.classList.toggle("pane-open", !!address);
  if (address === S.selected) return;
  const before = current();
  if (before) {
    S.drafts.set(before.address, ta.value);
    if (S.text != null && viewOf(before) === "chat") {
      S.chats.delete(before.address);
      S.chats.set(before.address, { nodes: [...$("chat").childNodes], text: S.text, turns: S.turns });
      if (S.chats.size > 8) S.chats.delete(S.chats.keys().next().value);
    }
  }
  S.selected = address; S.stick = S.settle = true; S.activeTurn = -1;
  const t = current(), kept = t && viewOf(t) === "chat" ? S.chats.get(address) : null;
  S.text = kept?.text ?? null; S.turns = kept?.turns ?? [];
  const known = t ? S.screens.get(address) : undefined;
  $("chat").replaceChildren(...(kept?.nodes ?? [])); $("term").textContent = ""; $("snap-note").textContent = "";
  ta.value = S.drafts.get(address) ?? ""; S.goto = null;
  S.listHtml = ""; S.miniHtml = ""; renderList(); renderTurns();
  closeMenu(); S.lastSig = sigOf(t); renderHead(); grow();
  if (kept) { const vp = $("viewport"); vp.scrollTop = vp.scrollHeight; $("jump").hidden = true; spy(); }
  // a screen fetched ahead, or newer than the drawn one, needs no waiting for
  if (known !== undefined && known !== S.text) { S.text = known; draw(); }
  showNote(); renderSending();
}
function renderHead() {
  const t = current(); $("welcome").hidden = !!t; $("pane").hidden = !t; if (!t) return;
  const st = stateOf(t), live = t.state === "live";
  const markHtml = markOf(t); if ($("d-mark").innerHTML !== markHtml) $("d-mark").innerHTML = markHtml;
  $("d-title").textContent = nameOf(t); $("d-title").title = t.title || nameOf(t);
  const sub = [t.agent?.name ?? "shell", `<code>${esc(t.address)}</code>`, t.agent ? esc(T("head.turn", { n: t.turn })) : ""].filter(Boolean).join(" · ");
  if ($("d-sub").innerHTML !== sub) $("d-sub").innerHTML = sub;
  const prog = t.status?.progress != null && (st === "working" || st === "blocked") ? ` ${t.status.progress}%` : "";
  const pill = $("d-status"); pill.className = `pill ${st}`;
  const pillHtml = `<i class="dot ${esc(st)}"></i>${esc(status(st))}${esc(prog)}${st === "finished" && t.exit_code != null ? ` · ${esc(t.exit_code)}` : ""}`;
  if (pill.innerHTML !== pillHtml) pill.innerHTML = pillHtml;
  for (const b of $("seg").children) b.classList.toggle("on", b.dataset.view === viewOf(t));
  // the terminal view of a live terminal is the terminal: no composer, the keys go to it
  const typing = live && viewOf(t) === "term";
  $("pane").classList.toggle("is-term", typing); document.body.classList.toggle("term-view", typing); $("xterm").hidden = !typing;
  $("chat").hidden = viewOf(t) !== "chat"; $("term").hidden = viewOf(t) !== "term" || typing;
  $("d-cwd").textContent = shortPath(cwdOf(t)); $("d-cwd").title = cwdOf(t);
  // composer
  $("send-text").disabled = !live; $("send-text").placeholder = live ? T(queues(t) ? "compose.phQueue" : "compose.ph", { name: t.agent?.name ?? T("st.shell") }) : T("compose.ended");
  $("send").disabled = !live || !$("send-text").value.trim();
  $("stop").hidden = !(live && (st === "working" || st === "blocked"));
  const blocked = live && st === "blocked";
  $("blocked").hidden = !blocked;
  if (blocked) $("blocked-msg").textContent = `${blockKind(t.status?.kind) ?? status("blocked")}${t.status?.msg ? ": " + stripMd(t.status.msg) : ""}`;
  renderAgentUsage(); renderModel(); renderSendKey(); renderQueue();
  // menu
  $("m-keep").lastElementChild.textContent = T("menu.keep", { v: T(t.keep ? "on" : "off") }); $("m-keep").disabled = !live;
  $("m-kill").disabled = !live; $("m-rm").disabled = live;
  syncLink();
}

// ---- the terminal on show: its screen as text for the chat, or the terminal itself ----
let link = null, linkNo = 0;
const poke = () => { if (link?.mode === "screen") tell({}); };
/** Tells the server what this page shows now, when that is something else than before. */
function syncLink() {
  const t = current(), term = !!t && t.state === "live" && viewOf(t) === "term";
  const key = !t ? "" : term ? `term|${t.address}` : document.hidden ? "" : `screen|${t.address}|${S.lines}|${t.state}`;
  if ((link?.key ?? "") === key) return;
  dropLink();
  if (!key) { tell({ show: null }); return; }
  if (term) openTerm(t, key);
  else if (tell({ show: "screen", n: ++linkNo, address: t.address, lines: S.lines, src: S.sources.get(t.address)?.tag ?? "", ...have(t.address) })) link = { key, mode: "screen", n: linkNo, address: t.address };
}
function dropLink() {
  const old = link; link = null;
  // a draft carried into the prompt and left as it was comes back to the composer
  if (!old?.draft || !takesDraft(S.state?.terminals.find((x) => x.address === old.address)) || !tell({ back: chars(old.draft).length })) return;
  S.drafts.set(old.address, old.draft);
  if (S.selected === old.address) { ta.value = old.draft; grow(); }
}
// ---- the screens of the last visit, kept in this browser: a page opened again shows them at once and asks only what changed ----
/** Names a text (live.rs has the same): two 32-bit FNV-1a sums and its length. */
function digest(text) {
  let a = 0x811c9dc5, b = 0x1234567;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ c, 0x01000197); }
  return `${(a >>> 0).toString(16)}.${(b >>> 0).toString(16)}.${text.length}`;
}
const have = (address) => (!bases.has(address) && S.screens.has(address) ? { have: digest(S.screens.get(address)) } : {});
const shelf = new Promise((resolve) => {
  try { const r = indexedDB.open("samaritan", 1); r.onupgradeneeded = () => r.result.createObjectStore("screens"); r.onsuccess = () => resolve(r.result); r.onerror = r.onblocked = () => resolve(null); } catch { resolve(null); }
});
/** settled when what was kept is back (or cannot be): asking first would fetch it all again */
const recalled = Promise.race([new Promise((r) => setTimeout(r, 400)), shelf.then((db) => db && new Promise((resolve) => {
  const store = db.transaction("screens").objectStore("screens"), keys = store.getAllKeys(), all = store.getAll();
  all.onerror = resolve;
  all.onsuccess = () => {
    all.result.forEach((x, i) => {
      const address = keys.result[i]; if (S.screens.has(address)) return;
      S.screens.set(address, x.text); if (x.model) S.transcript.set(address, x.model);
      if (x.messages) S.sources.set(address, { tag: x.tag, messages: x.messages, src: window.hcChat.sources(x.messages) });
      if (x.prompts) learn(address, x.record, x.prompts); else S.sources.delete(address);
    });
    const t = current(); if (t && S.text == null && S.screens.has(t.address)) { S.text = S.screens.get(t.address); drawSoon(); }
    resolve();
  };
}))]);
const unsaved = new Set(); let saving = 0;
function remember(address) { unsaved.add(address); saving ||= setTimeout(save, 3000); }
async function save() {
  clearTimeout(saving); saving = 0;
  const db = await shelf; if (!db || !S.state) return;
  const store = db.transaction("screens", "readwrite").objectStore("screens"), known = new Set(S.state.terminals.map((t) => t.address));
  for (const address of unsaved) { const from = S.sources.get(address); if (known.has(address)) store.put({ text: S.screens.get(address), tag: from?.tag, messages: from?.messages, prompts: S.hist.get(address)?.raw, record: S.hist.get(address)?.record, model: S.transcript.get(address) }, address); }
  unsaved.clear();
  // a terminal that was removed is not kept here either
  const keys = store.getAllKeys(); keys.onsuccess = () => { for (const k of keys.result) if (!known.has(k)) store.delete(k); };
}
addEventListener("pagehide", () => { if (unsaved.size) save(); });

/** what the server knows this page to have of each screen: a change comes as a difference to it */
const bases = new Map();
function onScreen(m) {
  if (warming === m.screen) { warming = null; warmSoon(); }
  const on = S.selected === m.screen;
  if (m.error) { if (on) $("snap-note").textContent = T("note.fail", { e: m.error }); return; }
  const had = bases.get(m.screen) ?? (m.same ? S.screens.get(m.screen) : ""), text = had.slice(0, m.at) + m.ins + had.slice(m.at + m.del);
  bases.set(m.screen, text);
  const known = S.screens.get(m.screen) === text; S.screens.set(m.screen, text);
  S.notes.set(m.screen, [m.complete === false ? "note.incomplete" : "", m.why === "working" ? "note.working" : ""].filter(Boolean));
  if (m.model) S.transcript.set(m.screen, m.model);
  const messages = m.more ? [...(S.sources.get(m.screen)?.messages ?? []).slice(m.more.drop), ...m.more.add] : m.messages;
  if (messages) S.sources.set(m.screen, { tag: m.src, messages, src: window.hcChat.sources(messages) });
  if (m.prompts) learn(m.screen, m.record, m.prompts);
  if (!m.same || messages) remember(m.screen);
  if (!on) return;
  showNote();
  if (!known || messages || S.text !== text) { S.text = text; drawSoon(); }
}
/** The list of a conversation's turns came: another record (a /clear, a /resume) is another conversation. */
function learn(address, record, raw) {
  const had = S.hist.get(address), prompts = (raw ?? []).map(([t, n, k, at]) => ({ t, n, k, at }));
  if (had && had.record === record) {
    // a turn that was gone back to and written anew is another turn
    for (const i of [...had.turns.keys()]) if (prompts[i]?.t !== had.prompts[i]?.t || prompts[i]?.at !== had.prompts[i]?.at || prompts[i].n < had.prompts[i].n) had.turns.delete(i);
    had.raw = raw; had.prompts = prompts;
  } else S.hist.set(address, { record, raw, prompts, turns: new Map(), base: null, start: null, waits: false });
}
/** Asks for the turns before those drawn, once the top is near; `from`: at least back to that one. */
function older(from) {
  const t = current(), h = t && S.hist.get(t.address), vp = $("viewport");
  if (!h || h.waits || h.start == null || viewOf(t) !== "chat" || !S.turns.length) return;
  let to = S.turns.base === h.start && S.turns[h.start]?.part ? h.start + 1 : S.turns.base;
  // what the screen has wrong is fetched at once; what came before it when it is wanted
  if (from == null && h.need) [from, to] = h.need;
  else if (!to || (from == null && vp.scrollTop > 800)) return;
  if (tell({ older: true, address: t.address, to, ...(from != null ? { from } : {}) })) { h.waits = true; showOlder(); }
}
function onOlder(m) {
  const h = S.hist.get(m.older); if (!h) return;
  h.waits = false;
  for (const [i, turn] of m.turns.entries()) h.turns.set(m.from + i, window.hcChat.recorded(turn));
  if (m.turns.length) h.base = Math.min(h.base ?? m.from, m.from);
  if (S.selected !== m.older || S.text == null) return;
  // what comes in above must not move what is being read
  const vp = $("viewport"), below = vp.scrollHeight - vp.scrollTop;
  vp.style.overflowAnchor = "none";
  if (m.turns.length) draw(); else showOlder();
  if (!S.stick) vp.scrollTop = vp.scrollHeight - below;
  requestAnimationFrame(() => { vp.style.overflowAnchor = ""; });
  if (S.goto != null) { const i = S.goto; S.goto = null; goTurn(i); } else if (m.turns.length) older();
}
/** the line above the first turn drawn: there is more, it is coming, or this is where the conversation began */
function showOlder() {
  const t = current(), h = t && S.hist.get(t.address), el = $("older"), chat = t && viewOf(t) === "chat" && S.turns.length > 0;
  el.hidden = !chat || h?.start == null;
  if (!el.hidden) { const more = S.turns.base > 0 || S.turns[h.start]?.part; el.disabled = !more; el.textContent = T(h.waits ? "chat.olderWait" : more ? "chat.older" : "chat.start"); }
}
const showNote = () => { $("snap-note").textContent = (S.notes.get(S.selected) ?? []).map((k) => T(k)).join(" · "); };
let drawing = 0;
/** one drawing a frame, however many changes came */
function drawSoon() { drawing ||= requestAnimationFrame(() => { drawing = 0; draw(); }); }

/**
 * The other agents' screens are fetched ahead, one at a time and only when nothing else is waited for, and
 * again when an agent has moved on: opening one shows it at once and only then asks what is new.
 */
let warming = null, warmTimer = 0; const warmed = new Map();
function warmSoon() { clearTimeout(warmTimer); warmTimer = setTimeout(warmNext, 400); }
function warmNext() {
  if (warming || !mdReady || document.hidden || !S.state || (link?.mode === "screen" && !bases.has(link.address)) || (link?.mode === "term" && !xterm?.drawn)) return;
  // one that works is read once; its next screens are for when it is opened or done
  const next = S.state.terminals.find((t) => t.state === "live" && t.address !== S.selected && warmed.get(t.address) !== sigOf(t) && !(warmed.has(t.address) && stateOf(t) === "working"));
  if (next) { if (tell({ warm: true, address: next.address, lines: S.lines, src: S.sources.get(next.address)?.tag ?? "", ...have(next.address) })) { warming = next.address; warmed.set(next.address, sigOf(next)); } }
  else if (!S.quiet && !quieting) { quieting = true; settle(); }
}
let quieting = false;
/** What the page may ask for later, fetched when nothing else is waited for: the terminal, formulas and their faces, and the page itself (sw.js). */
async function settle() {
  const face = (f) => document.fonts.load(f).catch(() => {});
  await loadXterm().catch(() => {});
  await loadMath().catch(() => {});
  for (const f of [`bold 13px ${XFONT}`, "16px KaTeX_Main", "italic 16px KaTeX_Math", "16px KaTeX_Size1"]) await face(f);
  await navigator.serviceWorker?.register("/sw.js").catch(() => {});
  S.quiet = true;
}

// ---- the libraries, each fetched once the page shows ----
const loadScript = (src) => new Promise((resolve, reject) => { const el = document.createElement("script"); el.src = src; el.onload = resolve; el.onerror = () => reject(new Error(src)); document.head.append(el); });
const loadCss = (href) => { const el = document.createElement("link"); el.rel = "stylesheet"; el.href = href; document.head.append(el); };
/** a library is here: what was drawn without it is drawn again */
const redraw = () => { window.hcChat.reset(); S.chats.clear(); if (S.text != null) draw(); };
let mdReady = false, mathLoading = null;
/** Markdown and code; answers show as plain text until then */
function loadMd(tries = 3) {
  Promise.all([window.marked || loadScript(window.ASSETS.marked), window.hljs || loadScript(window.ASSETS.highlight)])
    .then(() => { mdReady = true; redraw(); warmSoon(); }, () => { if (tries) setTimeout(loadMd, 2000, tries - 1); else { mdReady = true; warmSoon(); } });
}
/** formulas: at the first one met, else when the page is quiet */
function loadMath() {
  return (mathLoading ??= (loadCss(window.ASSETS.katexCss), loadScript(window.ASSETS.katex)).then(() => { if (window.hcChat.wantsMath) redraw(); }, (e) => { mathLoading = null; throw e; }));
}
window.hcChat.onMath = () => { loadMath().catch(() => {}); };

// ---- the terminal itself: xterm.js, fetched once the page is quiet or a terminal is opened ----
let xtermLoading = null;
function loadXterm() {
  return (xtermLoading ??= (async () => {
    loadCss(window.ASSETS.xtermCss);
    await Promise.all([loadScript(window.ASSETS.xterm), document.fonts.load(`13px ${XFONT}`).catch(() => {})]);
  })().catch((e) => { xtermLoading = null; throw e; }));
}
const XFONT = '"JetBrains Mono Web"';
const XTERMS = 6;
/** The drawn terminal of an address; the last few are kept, so going back to one shows it at once. */
function xtermOf(address) {
  let x = xterms.get(address);
  if (x) { xterms.delete(address); xterms.set(address, x); return x; }
  if (xterms.size >= XTERMS) { const [old, gone] = xterms.entries().next().value; xterms.delete(old); gone.term.dispose(); gone.box.remove(); }
  const box = document.createElement("div"); box.className = "xterm-one"; $("xterm").append(box);
  const term = new window.Terminal({ fontFamily: `${XFONT}, Consolas, Menlo, "DejaVu Sans Mono", "Noto Sans Mono CJK SC", monospace`, fontSize: 13, lineHeight: 1,
    scrollback: 5000, cursorBlink: true, allowProposedApi: true, macOptionIsMeta: true, theme: xtermTheme(),
    // agents colour their text for a dark screen: on a light theme it is darkened until it reads
    minimumContrastRatio: 4.5 });
  const fit = new window.FitAddon.FitAddon(); term.loadAddon(fit);
  term.loadAddon(new window.UnicodeGraphemesAddon.UnicodeGraphemesAddon());
  term.open(box); noLogin(box);
  x = { term, fit, box, drawn: false }; xterms.set(address, x);
  // Ctrl+V is the browser's paste (xterm would send ^V), and Ctrl+C copies while something is selected
  term.attachCustomKeyEventHandler((e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return true;
    const key = e.key.toLowerCase();
    if (key === "v" || e.code === "KeyV") return false;
    if ((key === "c" || e.code === "KeyC") && term.hasSelection()) {
      if (e.type === "keydown") { e.preventDefault(); navigator.clipboard?.writeText(term.getSelection()).catch(() => {}); term.clearSelection(); }
      return false;
    }
    return true;
  });
  // xterm tells its own answers to the program's questions from what a person types only inside its core
  let person = false; const core = term._core?.coreService; core?.onUserInput?.(() => { person = true; });
  term.onData((i) => { const typed = person || !core?.onUserInput; person = false; if (xterm === x) sendKeys(typed ? { i } : { i, a: true }); });
  term.onBinary((i) => { if (xterm === x) sendKeys({ i }); });
  term.onResize(({ cols, rows }) => { if (xterm === x && link?.mode === "term") tell({ size: [cols, rows] }); });
  return x;
}
/**
 * hc starts terminals at 200 columns, and Codex and Antigravity never draw their history again: at another
 * width every row of it would break in two. So the terminal keeps its 200 columns and the text is made
 * to fit, down to a size still readable; a pane too narrow for that gets its own number of columns.
 */
const COLS = 200, FONT = 13, FONT_MIN = 9.5;
function fitTerm(x) {
  const { term, fit } = x; term.options.fontSize = FONT;
  let d = fit.proposeDimensions(); if (!d?.cols) return;
  let cols = d.cols;
  if (cols >= COLS) cols = COLS;
  else for (let size = Math.floor((FONT * cols / COLS) * 4 + 1) / 4; size >= FONT_MIN; size -= 0.25) {
    term.options.fontSize = size; d = fit.proposeDimensions();
    if (d.cols >= COLS) { cols = COLS; break; }
  }
  if (cols !== COLS) { term.options.fontSize = FONT; d = fit.proposeDimensions(); cols = d.cols; }
  if (term.cols !== cols || term.rows !== d.rows) term.resize(cols, d.rows);
}

/**
 * Over a slow link a key would show only a round trip after it was pressed. What is typed is drawn at the
 * cursor at once and gives way, letter by letter, to the program's own echo. A shell must first have
 * echoed something on the line (a password prompt does not), and what no echo confirms soon goes away.
 */
const echo = { el: Object.assign(document.createElement("div"), { className: "xterm-echo", hidden: true }), q: [], x: 0, y: 0, trust: false, timer: 0 };
const cellsOf = (g) => xterm?.term._core?.unicodeService?.getStringCellWidth?.(g) ?? 1;
function echoReset(trust) { clearTimeout(echo.timer); echo.q = []; echo.trust = trust; echo.el.hidden = true; }
function echoPaint() {
  const { term, box } = xterm, screen = box.querySelector(".xterm-screen"), b = term.buffer.active;
  if (!echo.trust || !echo.q.length || b.viewportY !== b.baseY || !screen) { echo.el.hidden = true; return; }
  const w = screen.clientWidth / term.cols, h = screen.clientHeight / term.rows; let at = echo.x, html = "";
  for (const g of echo.q) { const n = cellsOf(g); if (at + n >= term.cols) break; html += `<span style="width:${n * w}px">${esc(g)}</span>`; at += n; }
  if (echo.el.parentNode !== screen) screen.append(echo.el);
  echo.el.style.cssText = `left:${echo.x * w}px;top:${echo.y * h}px;height:${h}px;font:${term.options.fontSize}px/${h}px ${term.options.fontFamily}`;
  echo.el.innerHTML = `${html}<i style="width:${w}px"></i>`; echo.el.hidden = false;
}
function echoTyped(i) {
  if (rtt < 40 || !xterm?.drawn) return;
  if (i === "\x7f") { if (echo.q.length) { echo.q.pop(); echoPaint(); } return; }
  if (/[\x00-\x1f\x7f]/.test(i) || i.length > 100) { echoReset(echo.trust && (!i.includes("\r") || !!current()?.agent)); return; }
  const b = xterm.term.buffer.active;
  if (!echo.q.length) { echo.x = b.cursorX; echo.y = b.cursorY; }
  echo.q.push(...chars(i)); echoPaint(); echoWait();
}
function echoWait() { clearTimeout(echo.timer); echo.timer = setTimeout(() => echoReset(false), Math.max(900, rtt * 4)); }
/** the program drew: the letters now standing before its cursor are its own */
function echoSeen() {
  if (!echo.q.length) return;
  const b = xterm.term.buffer.active, by = b.cursorX - echo.x;
  if (by === 0) { if (b.cursorY !== echo.y) { echo.y = b.cursorY; echoPaint(); } return; }
  let k = 0, w = 0; while (k < echo.q.length && w < by) w += cellsOf(echo.q[k++]);
  if (by < 0 || w !== by || b.getLine(b.baseY + b.cursorY)?.translateToString(false, echo.x, b.cursorX) !== echo.q.slice(0, k).join("")) return;
  echo.q.splice(0, k); echo.x = b.cursorX; echo.y = b.cursorY; echo.trust = true;
  if (echo.q.length) echoWait(); else clearTimeout(echo.timer);
  echoPaint();
}
function sendKeys(m) { if (link?.mode !== "term") return; if (!m.a) { link.draft = null; echoTyped(m.i); } tell(m); }
{
  // once a drag or an animation has come to rest: each size makes the program draw again
  let rest = 0;
  new ResizeObserver(() => { clearTimeout(rest); rest = setTimeout(() => { if (xterm && !$("xterm").hidden && $("xterm").offsetWidth) { fitTerm(xterm); echoPaint(); } }, 120); }).observe($("xterm"));
}
function xtermTheme() {
  const css = getComputedStyle(document.documentElement), v = (name) => css.getPropertyValue(name).trim();
  const theme = { background: v("--bg"), foreground: v("--text"), cursor: v("--accent"), cursorAccent: v("--bg"), selectionBackground: `${v("--accent")}55` };
  if (document.documentElement.dataset.theme !== "dark") Object.assign(theme, { black: "#30302e", red: "#a8361f", green: "#4c6b22", yellow: "#8a5a00", blue: "#2f6299", magenta: "#7a4a98", cyan: "#1f6d70", white: "#73726c",
    brightBlack: "#6b6a64", brightRed: "#c0452b", brightGreen: "#5d8029", brightYellow: "#9c6a00", brightBlue: "#3a75b5", brightMagenta: "#8f5ab0", brightCyan: "#2a8286", brightWhite: "#3d3d3a" });
  return theme;
}
/** the last screen read stands in until the terminal has drawn its own */
function showWait(address) {
  const text = (S.screens.get(address) ?? "").replace(/\s+$/, "").split("\n").slice(-80).join("\n");
  $("xterm-wait").textContent = text || T("term.opening"); $("xterm-wait").hidden = false;
}
async function openTerm(t, key) {
  const mine = link = { key, mode: "wait", address: t.address, draft: null };
  for (const x of xterms.values()) x.box.hidden = true;
  xterm = null;
  if (xterms.get(t.address)?.drawn) $("xterm-wait").hidden = true; else showWait(t.address);
  try { await loadXterm(); } catch (e) { if (link === mine) link = null; toast(e.message, true); return; }
  if (link !== mine) return;
  xterm = xtermOf(t.address); xterm.box.hidden = false; xterm.fresh = true; fitTerm(xterm); echoReset(!!t.agent);
  const { term } = xterm, { background: bg, foreground: fg } = term.options.theme;
  if (!tell({ show: "term", n: ++linkNo, address: t.address, cols: term.cols, rows: term.rows, bg, fg })) { link = null; return; }
  mine.n = linkNo; mine.mode = "term";
  if (!matchMedia("(pointer: coarse)").matches) term.focus();
}
let unacked = 0;
function onBytes(data) {
  if (link?.mode !== "term" || !link.begun || !xterm) return;
  const x = xterm, mine = link, size = data.byteLength;
  // what it showed last time stays until the new screen is here, and goes in the same drawing
  if (x.fresh) { x.fresh = false; unacked = 0; x.term.write("\x1bc"); }
  x.term.write(data, () => {
    if (link !== mine) return;
    echoSeen();
    if (!x.drawn || !$("xterm-wait").hidden) { const b = x.term.buffer.active; for (let y = b.length - 1; y >= 0; y--) if (b.getLine(y)?.translateToString(true).trim()) { x.drawn = true; requestAnimationFrame(() => { if (xterm === x) $("xterm-wait").hidden = true; }); warmSoon(); break; } }
    unacked += size; if (unacked >= 32768) { tell({ ack: unacked }); unacked = 0; }
  });
}
/** attached: the composer's draft goes on in the agent's own prompt */
function carryDraft() {
  if (link?.mode !== "term" || !ta.value.trim() || ta.value.length > DRAFT_MAX || !takesDraft(current())) return;
  link.draft = ta.value; tell({ draft: ta.value }); ta.value = ""; S.drafts.delete(link.address); grow();
}
$("term-keys").addEventListener("click", (e) => {
  const b = e.target.closest("[data-seq]"); if (!b) return;
  sendKeys({ i: { esc: "\x1b", tab: "\t", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", enter: "\r", stop: "\x03" }[b.dataset.seq] });
});
addEventListener("focus", () => { if (link?.mode === "term") tell({ focus: true }); });
addEventListener("pagehide", dropLink);
addEventListener("pageshow", () => syncLink());

function draw() {
  const t = current(); if (!t || S.text == null) return;
  const vp = $("viewport");
  // the turns are read in both views: the list on the right serves the terminal view too
  if (viewOf(t) === "chat") {
    const open = S.open.get(t.address) ?? new Set();
    S.turns = window.hcChat.render($("chat"), S.text, t.agent?.id ?? "generic", { open, src: S.sources.get(t.address)?.src, hist: S.hist.get(t.address), brief: S.brief, live: stateOf(t) === "working" });
    if (!S.turns.length) $("chat").innerHTML = `<div class="chat-empty">${esc(T("chat.empty"))}<br><small>${esc(T("chat.emptyHint"))}</small></div>`;
    if (S.turns.changed) fitMath();
  } else {
    $("term").textContent = S.text;
    S.turns = window.hcChat.compose(S.text, t.agent?.id ?? "generic", { src: S.sources.get(t.address)?.src, hist: S.hist.get(t.address), live: stateOf(t) === "working" });
  }
  readScreenModel(t, S.text);
  $("jump").hidden = S.stick;
  renderTurns(); renderSending(); showOlder();
  // nothing drawn differently (a spinner's tick): the page need not be laid out to find that out
  if (S.turns.changed === false && !S.settle) return;
  S.settle = false;
  if (S.stick) vp.scrollTop = vp.scrollHeight;
  spy(); older();
}
/** a display formula wider than the chat is drawn smaller rather than scrolled sideways */
function fitMath() {
  for (const el of $("chat").querySelectorAll(".katex-display")) {
    const k = el.firstElementChild; if (!k) continue;
    el.style.fontSize = "";
    const over = k.scrollWidth / Math.max(1, el.clientWidth);
    if (over > 1.005) el.style.fontSize = `${Math.max(0.45, 1 / over).toFixed(3)}em`;
  }
}
let fitTimer = 0;
addEventListener("resize", () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitMath, 120); });

// ---- the model an agent runs ----
/**
 * Read from the agent's own status line where it draws one: Codex "GPT-6.3-Astra high · ~/dir",
 * OpenCode "┃ Build · GLM-5.4 OpenCode Go · max", Antigravity "auto · Gemini Carbon · high". Claude Code
 * names its model only in its banner, so the server reads its transcript (it comes with the screen);
 * a "/model x" answered on the screen after the last message wins over the transcript.
 */
const EFFORT = "minimal|low|medium|high|xhigh|max";
function screenModel(text, agent) {
  const lines = text.split("\n");
  const bottom = lines.slice(-80);
  if (agent === "codex") {
    for (let i = bottom.length - 1; i >= 0; i--) {
      const m = new RegExp(`^\\s{0,4}([A-Za-z][^·•›└│\\s]*(?: [^·•›└│\\s]+)*?)(?: (${EFFORT}))? · (?:~|/)`).exec(bottom[i]);
      if (m) return { model: m[1], effort: m[2] ?? "" };
    }
  } else if (agent === "opencode") {
    for (let i = bottom.length - 1; i >= 0; i--) {
      const m = /^\s*┃\s+([^·┃]+?) · ([^·]+?)(?: · (\S+))?\s*$/.exec(bottom[i]);
      if (!m) continue;
      // the bare model's name, as the answers' footers write it ("Build · GLM-5.4 · 14m 48s")
      let model = m[2];
      for (let j = lines.length - 1; j >= 0; j--) {
        const f = /^\s*\S?\s*\w+ · ([^·]+?) · \d/.exec(lines[j]);
        if (f && model.startsWith(f[1])) { model = f[1]; break; }
      }
      return { model, effort: m[3] ?? "", mode: m[1] };
    }
  } else if (agent === "agy" || agent === "gemini") {
    for (let i = bottom.length - 1; i >= 0; i--) {
      const m = new RegExp(`(?:^|\\s)[\\w-]+ · ([^·]+?) · (${EFFORT})\\s*$`).exec(bottom[i]);
      if (m) return { model: m[1].trim(), effort: m[2] };
    }
  } else if (agent === "claude") {
    let set = null, effort = "", banner = null;
    for (const line of lines) {
      // the banner: "Opus 5.5 with high effort · Claude Pro"
      const b = /^\S*\s+((?:Opus|Sonnet|Haiku|Fable|Mythos) [\d.]+)(?: with (\w+) effort)? · /.exec(line);
      if (b) { banner = b[1]; effort = b[2] ?? effort; }
      // "/model x" answered: "Set model to Sonnet 5.5 and saved as your default…", "Kept model as Opus 5.5 (default)"
      const s = /^\s*⎿\s+(?:Set model to|Kept model as) (.+?)\s*$/.exec(line);
      if (s) {
        const said = s[1].replace(/\s+and saved as .*$/, "").replace(/\s+with (\w+) effort/, (_, e) => { effort = e; return ""; });
        const id = /\((claude-[\w.-]+)\)/.exec(said)?.[1] ?? "";
        set = { model: said.replace(/\s*\([^)]*\)/g, "").trim(), id };
      }
      if (/^\s*[❯>] (?!\/)\S/.test(line)) set = null;
    }
    return set ? { ...set, effort, fromScreen: true } : { model: null, effort, banner };
  }
  return null;
}
function readScreenModel(t, text) {
  const agent = t.agent?.id; if (!agent) return;
  const m = screenModel(text, agent); if (!m) return;
  const prev = S.models.get(t.address);
  if (agent === "claude") {
    const id = S.transcript.get(t.address) ?? null;
    const next = m.fromScreen ? { model: m.model, effort: m.effort, id: m.id } : id ? { model: claudeName(id), effort: m.effort, id }
      : m.banner ? { model: m.banner, effort: m.effort, id: "" } : null;
    if (next) S.models.set(t.address, next);
  } else if (m.model) S.models.set(t.address, m);
  const now = S.models.get(t.address);
  if (JSON.stringify(prev) !== JSON.stringify(now)) renderModel();
}
/** Claude Code's model id as its own status line names it: claude-opus-5-5 is "Opus 5.5" (Ovis's modelLabel) */
function claudeName(id) {
  const m = /^(?:anthropic\/)?claude-(opus|sonnet|haiku|fable|mythos)-([1-9]\d?)(?:-(0|[1-9]\d?))?$/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] === undefined ? "" : "." + m[3]}` : id;
}
function renderModel() {
  const t = current(), m = t && S.models.get(t.address);
  $("model-chip").hidden = !m?.model;
  if (!m?.model) return;
  $("model-name").textContent = m.model; $("model-effort").textContent = m.effort ?? "";
}

// ---- the turn list (right) ----
function turnMeta(turn, i, last) {
  const tools = turn.ghost?.k ?? turn.items.filter((x) => x.kind === "tool").length;
  const says = turn.ghost?.n ?? turn.items.filter((x) => x.kind === "assistant").length;
  const t = current();
  if (last && t && stateOf(t) === "working") return { text: T("turns.live"), live: true };
  return { text: [says ? T("turns.replies", { n: says }) : "", tools ? T("turns.tools", { n: tools }) : ""].filter(Boolean).join(" · ") || "—", live: false };
}
/** `/model`, `/login`, `! ls`: a command to the program, which the agent did not answer. One it did (`/review`) is a turn. */
const isCommand = (turn) => /^(\/[a-z][\w:-]*(\s|$)|! )/i.test(turn.user ?? "") && !(turn.ghost?.n ?? turn.items.some((x) => x.kind === "assistant"));
/** marks the turn the chat is at; at a command, which is not listed, the one before it */
function markTurn() {
  let on = null;
  for (const b of $("turns").querySelectorAll(".turn-item")) { b.classList.remove("on"); if (Number(b.dataset.go) <= S.activeTurn) on = b; }
  on?.classList.add("on"); return on;
}
function renderTurns() {
  const t = current();
  let html, n = 0;
  const listed = S.turns.filter((turn) => !isCommand(turn));
  if (!t) html = `<div class="turns-empty">${esc(T("turns.pick"))}</div>`;
  else if (!listed.length) html = `<div class="turns-empty">${esc(T("turns.none"))}</div>`;
  else html = S.turns.map((turn, i) => {
    if (isCommand(turn)) return "";
    const m = turnMeta(turn, i, i === S.turns.length - 1); n++;
    const p = turn.user ? stripMd(turn.user).slice(0, 200) : T("turns.earlier");
    return `<button class="turn-item${turn.user ? "" : " nouser"}${m.live ? " live" : ""}" data-go="${i}"${turn.user ? ` data-tip="" data-tip-sub="${esc(turn.user.replace(/\*\*|`+/g, "").slice(0, 600))}"` : ""}><span class="n">${n}</span><span class="p">${esc(p)}</span><span class="m">${esc(m.text)}</span></button>`;
  }).join("");
  $("turn-count").textContent = listed.length ? T("turns.count", { n: listed.filter((x) => x.user).length }) : "";
  if (html !== S.turnsHtml) { S.turnsHtml = html; $("turns").innerHTML = html; markTurn(); }
}
/** which turn the chat is reading: the last one whose top has passed the top of the view */
function spy() {
  const t = current(); if (!t || viewOf(t) !== "chat") return;
  const vp = $("viewport"), els = $("chat").querySelectorAll(".turn[data-turn]");
  let active = els.length ? S.turns.base ?? 0 : -1;
  for (const el of els) { if (el.offsetTop - vp.scrollTop <= 90) active = Number(el.dataset.turn); else break; }
  if (vp.scrollHeight - vp.scrollTop - vp.clientHeight < 4 && els.length) active = Number(els[els.length - 1].dataset.turn);
  if (active === S.activeTurn) return;
  S.activeTurn = active;
  markTurn()?.scrollIntoView({ block: "nearest" });
}
$("turns").addEventListener("click", (e) => {
  const b = e.target.closest("[data-go]"); const t = current(); if (!b || !t) return;
  const i = Number(b.dataset.go);
  if (viewOf(t) !== "chat") { S.view.set(t.address, "chat"); renderHead(); draw(); }
  goTurn(i, true);
  if (matchMedia("(max-width: 1240px)").matches) openRail(false);
});
$("older").onclick = () => older(Math.max(0, S.turns.base - 1));
/** Scrolls to a turn; one not fetched yet is fetched first. */
function goTurn(i, smooth) {
  const el = $("chat").querySelector(`.turn[data-turn="${i}"]`), vp = $("viewport");
  S.stick = false;
  if (!el) { if (S.turns[i]?.ghost) { S.goto = i; older(i); } return; }
  vp.scrollTo({ top: Math.max(0, el.offsetTop - 12), behavior: smooth ? "smooth" : "auto" });
  el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 900);
}
let spyFrame = 0;
$("viewport").addEventListener("scroll", () => {
  const vp = $("viewport");
  S.stick = vp.scrollHeight - vp.scrollTop - vp.clientHeight < 60;
  $("jump").hidden = S.stick;
  if (!spyFrame) spyFrame = requestAnimationFrame(() => { spyFrame = 0; spy(); older(); });
}, { passive: true });
$("jump").onclick = () => { S.stick = true; const vp = $("viewport"); vp.scrollTo({ top: vp.scrollHeight, behavior: "smooth" }); };
const wide = () => !matchMedia("(max-width: 1240px)").matches;
function openRail(on) { document.body.classList.toggle("rail-open", on); }
if (store.get("rail", "on") === "off") document.body.classList.add("rail-off");
$("rail-toggle").onclick = () => {
  if (wide()) { const off = document.body.classList.toggle("rail-off"); store.set("rail", off ? "off" : "on"); setTimeout(fitMath, 50); }
  else openRail(!document.body.classList.contains("rail-open"));
};
$("rail-close").onclick = () => { if (wide()) { document.body.classList.add("rail-off"); store.set("rail", "off"); setTimeout(fitMath, 50); } else openRail(false); };
$("scrim").onclick = () => openRail(false);

$("chat").addEventListener("toggle", (e) => {
  const d = e.target; if (!(d instanceof HTMLDetailsElement) || !d.dataset.key || !S.selected) return;
  if (!S.open.has(S.selected)) S.open.set(S.selected, new Set());
  const set = S.open.get(S.selected); if (d.open) set.add(d.dataset.key); else set.delete(d.dataset.key);
  if (d.open) fitMath();
}, true);
$("chat").addEventListener("click", async (e) => {
  const btn = e.target.closest(".copy"); if (!btn) return;
  const code = btn.closest(".codeblock")?.querySelector("pre")?.innerText ?? "";
  try { await navigator.clipboard.writeText(code); btn.textContent = T("chat.copied"); setTimeout(() => { btn.textContent = T("chat.copy"); }, 1200); } catch { toast(T("t.copyFail"), true); }
});
$("seg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-view]"); const t = current(); if (!b || !t) return;
  S.view.set(t.address, b.dataset.view); S.stick = S.settle = true; renderHead(); draw();
  if (viewOf(t) === "chat" && !ta.disabled && !matchMedia("(pointer: coarse)").matches) ta.focus({ preventScroll: true });
});
document.addEventListener("visibilitychange", () => { syncLink(); warmSoon(); });
// the libraries come after the page: what was drawn without them is drawn again
addEventListener("load", () => draw());

// ---- plan limits, as Ovis draws them ----
/** the limit a chip shows: the plan-wide 5-hour window, else the one nearest its end (Ovis's glanceWindow) */
function glanceWindow(p) {
  return p.windows.find((w) => w.kind === "session" && w.scope === null) ?? [...p.windows].sort((a, b) => b.used_percent - a.used_percent)[0] ?? null;
}
/** the popover's order: the plan-wide windows first, then each model's own; within each the shortest span first */
function windowsOf(p) {
  const scopes = [null, ...new Set(p.windows.map((w) => w.scope).filter((s) => s !== null))];
  return [...p.windows].sort((a, b) => (scopes.indexOf(a.scope) - scopes.indexOf(b.scope)) || ((WINDOW_ORDER[a.kind] ?? 9) - (WINDOW_ORDER[b.kind] ?? 9)));
}
const windowLabel = (w) => (WINDOW_ORDER[w.kind] != null ? T("w." + w.kind) : w.kind) + (w.scope ? ` · ${w.scope === "Other models" ? T("w.other") : w.scope}` : "");
const providers = () => (S.usage?.providers ?? []);
function renderUsage() {
  const list = providers();
  $("usage").hidden = !list.length && !S.usageError;
  $("usage-strip").innerHTML = list.map((p) => {
    const w = glanceWindow(p);
    const high = w && w.used_percent >= HIGH_PERCENT;
    return `<span class="usage-chip${high ? " is-high" : ""}${p.problem ? " has-problem" : ""}">${mark(PROVIDER_MARK[p.id], PROVIDER_NAME[p.id])}<span class="usage-chip-value">${w ? pct(left(w)) : "—"}</span><span class="usage-chip-bar" style="--fill:${w ? left(w) : 0}%"></span></span>`;
  }).join("") || `<span class="usage-chip-value">${esc(T("usage.title"))}</span>`;
  $("usage-strip").ariaLabel = list.map((p) => { const w = glanceWindow(p); return `${PROVIDER_NAME[p.id] ?? p.id}${S.accounts[p.id] ? " · " + S.accounts[p.id] : ""} · ${w ? `${windowLabel(w)} ${T("usage.left", { p: pct(left(w)) })}` : "—"}`; }).join("\n") || T("usage.title");
  if (!$("usage-pop").hidden) renderUsagePopover();
  renderAgentUsage();
}
function renderUsagePopover() {
  renderEye();
  const now = Date.now();
  const problem = (p) => (["expired", "rate_limited", "failed", "locked"].includes(p.problem) ? T("u." + p.problem, { name: PROVIDER_NAME[p.id] ?? p.id }) : null);
  let html = providers().map((p) => {
    const rows = windowsOf(p).map((w) => {
      const reset = resetIn(w.resets_at, now), v = left(w);
      return `<div class="usage-row${w.used_percent >= HIGH_PERCENT ? " is-high" : ""}"><span class="usage-row-label">${esc(windowLabel(w))}</span>${reset ? `<span class="usage-row-reset">${esc(T("usage.reset", { t: reset }))}</span>` : ""}`
        + `<span class="usage-row-value">${esc(T("usage.left", { p: pct(v) }))}</span><span class="usage-bar"><span style="width:${v > 0 ? `max(4px, ${v}%)` : 0}"></span></span></div>`;
    }).join("");
    const c = p.credits;
    const credits = c?.kind === "balance" ? `<div class="usage-row"><span class="usage-row-label">${esc(T("u.credits"))}</span><span class="usage-row-value">${esc(c.unlimited ? T("u.unlimited") : (c.balance ?? T("u.some")))}</span></div>`
      : c?.kind === "spend" && c.used != null ? `<div class="usage-row"><span class="usage-row-label">${esc(T("u.overage"))}</span><span class="usage-row-value">${esc(c.used)}${c.limit != null ? ` / ${esc(c.limit)}` : ""} ${esc(c.currency)}</span></div>` : "";
    const exp = p.resets && resetIn(p.resets.expires_at, now);
    const resets = p.resets ? `<div class="usage-row"><span class="usage-row-label">${esc(T("u.resets"))}</span>${exp ? `<span class="usage-row-reset">${esc(T("u.expires", { t: exp }))}</span>` : ""}<span class="usage-row-value">${esc(T("u.resetsLeft", { n: p.resets.available }))}</span></div>` : "";
    const note = problem(p);
    return `<section class="usage-provider"><header class="usage-provider-head">${mark(PROVIDER_MARK[p.id], PROVIDER_NAME[p.id])}<span class="usage-provider-name">${esc(PROVIDER_NAME[p.id] ?? p.id)}</span>`
      + `${p.plan ? `<span class="usage-plan">${esc(p.plan)}</span>` : ""}${S.accounts[p.id] ? `<span class="usage-account" title="${esc(S.accounts[p.id])}">${esc(S.accounts[p.id])}</span>` : ""}</header>`
      + (p.recorded ? `<p class="usage-note">${esc(T("u.recorded", { by: p.recorded.by }) + (p.recorded.stale ? T("u.stale") : ""))}</p>` : "")
      + (note ? `<p class="usage-note${p.problem === "expired" || p.problem === "failed" ? " is-problem" : ""}">${esc(note)}</p>` : "")
      + rows + credits + resets + (!p.windows.length && !credits && !resets && !note ? `<p class="usage-note">${esc(T("u.noLimits"))}</p>` : "") + `</section>`;
  }).join("");
  if (!providers().length) html = `<p class="usage-note">${esc(S.usageError ?? T(S.usage ? "u.none" : "u.reading"))}</p>`;
  else if (S.usageError) html += `<p class="usage-note is-problem">${esc(S.usageError)}</p>`;
  for (const m of S.usage?.missing_commands ?? []) html += `<p class="usage-note">${esc(T("u.missing", { name: PROVIDER_NAME[m.provider] ?? m.provider, cmd: m.command }))}</p>`;
  $("usage-body").innerHTML = html;
  const checked = providers().map((p) => Date.parse(p.checked_at)).filter(Number.isFinite);
  if (checked.length) {
    const serverNow = S.usage.server_time ? Date.parse(S.usage.server_time) : S.usageAt;
    const ms = serverNow - Math.max(...checked) + (now - S.usageAt);
    $("q-upd").textContent = ms < 60_000 ? T("usage.updNow") : T("usage.upd", { a: age(ms) });
  } else $("q-upd").textContent = "";
}
/** the plan this agent spends, beside the send button: what is left of its glance window */
function renderAgentUsage() {
  const t = current(), el = $("agent-usage");
  const id = t && AGENT_PROVIDER[t.agent?.id];
  const p = id && providers().find((x) => x.id === id && x.windows.length);
  if (!p) { el.hidden = true; return; }
  const w = glanceWindow(p);
  const html = `${mark(PROVIDER_MARK[p.id])}<span class="${w.used_percent >= HIGH_PERCENT ? "high" : ""}">${esc(WINDOW_SHORT[w.kind] ?? w.kind)} ${esc(T("usage.left", { p: pct(left(w)) }))}</span>`;
  if (el.innerHTML !== html) el.innerHTML = html;
  const reset = resetIn(w.resets_at);
  el.title = `${PROVIDER_NAME[p.id]} · ${windowLabel(w)} ${T("usage.left", { p: pct(left(w)) })}${reset ? ` · ${T("usage.reset", { t: reset })}` : ""}`;
  el.hidden = false;
}
function openUsage(on) {
  $("usage-pop").hidden = !on; $("usage-strip").setAttribute("aria-expanded", String(on));
  if (on) { $("settings-pop").hidden = true; renderUsagePopover(); if (!S.usage) refreshUsage(); }
}
/** the eye: open while the addresses are shown */
function renderEye() {
  const b = $("q-accounts"), label = T(S.showAccounts ? "usage.hideAccounts" : "usage.showAccounts");
  b.title = label; b.setAttribute("aria-label", label); b.setAttribute("aria-pressed", String(S.showAccounts));
  b.querySelector("use").setAttribute("href", S.showAccounts ? "#i-eye" : "#i-eyeoff");
}
$("q-accounts").onclick = (e) => {
  e.stopPropagation(); S.showAccounts = !S.showAccounts; store.set("accounts", S.showAccounts ? "on" : "off");
  S.accounts = {}; askAccounts(); renderUsage();
};
async function refreshUsage() {
  if (S.usageBusy) return; S.usageBusy = true; $("q-refresh").classList.add("spin");
  try {
    const r = await fetch("/api/usage?refresh=1"); const d = await r.json();
    S.usage = d.usage; S.usageError = d.error; S.usageAt = Date.now(); renderUsage(); renderUsagePopover();
  } catch (e) { toast(T("u.fail", { e: e.message }), true); }
  finally { S.usageBusy = false; $("q-refresh").classList.remove("spin"); }
}
$("usage-strip").onclick = (e) => { e.stopPropagation(); openUsage($("usage-pop").hidden); };
$("q-refresh").onclick = refreshUsage;
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".side-foot")) { openUsage(false); openSettings(false); }
});

// ---- dialogs in the page's style: rename, confirm ----
for (const d of document.querySelectorAll("dialog")) {
  d.addEventListener("click", (e) => { if (e.target === d || e.target.closest("[data-close]")) d.close(); });
}
function confirmDialog(title, body, ok) {
  return new Promise((resolve) => {
    const d = $("confirm-dlg");
    $("confirm-title").textContent = title; $("confirm-body").textContent = body; $("confirm-ok").textContent = ok;
    d.returnValue = "";
    d.onclose = () => resolve(d.returnValue === "ok");
    $("confirm-form").onsubmit = (e) => { e.preventDefault(); d.close("ok"); };
    d.showModal(); $("confirm-ok").focus();
  });
}

// ---- actions ----
async function act(fn, okText) {
  try { const r = await fn(); if (okText) toast(typeof okText === "function" ? okText(r) : okText); return r; }
  catch (e) { toast(e.message, true); }
}
function closeMenu() { $("menu").hidden = true; }
$("more").onclick = (e) => { e.stopPropagation(); $("menu").hidden = !$("menu").hidden; };
document.addEventListener("click", (e) => { if (!e.target.closest(".menu-wrap")) closeMenu(); });
$("list").addEventListener("click", (e) => {
  const fold = e.target.closest("[data-fold]"); if (fold) { toggleFold(fold.dataset.fold); return; }
  const row = e.target.closest(".row"); if (row) select(row.dataset.address);
});
$("mini-list").addEventListener("click", (e) => { const row = e.target.closest(".mini-row"); if (row) select(row.dataset.address); });
$("chips").addEventListener("click", (e) => { const chip = e.target.closest(".chip"); if (chip) { S.filter = chip.dataset.filter; renderChips(); renderList(); } });
$("q").addEventListener("input", (e) => { S.query = e.target.value; renderList(); });
$("back").onclick = () => document.body.classList.remove("pane-open");
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeMenu(); openRail(false); openUsage(false); openSettings(false); return; }
  if (e.target.matches("input, textarea, select")) return;
  if (e.key === "/") { e.preventDefault(); if (mini()) $("side-toggle").click(); $("q").focus(); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const rows = [...document.querySelectorAll(mini() ? ".mini-row" : ".group:not(.folded) .row")]; if (!rows.length) return;
  const i = rows.findIndex((r) => r.dataset.address === S.selected);
  const next = rows[Math.min(rows.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))];
  select(next.dataset.address); document.querySelector(`[data-address="${CSS.escape(next.dataset.address)}"]:not([hidden])`)?.scrollIntoView({ block: "nearest" }); e.preventDefault();
});
$("stop").onclick = () => act(() => post(termUrl("interrupt")), (r) => T("t.pressed", { key: r.key, o: ["stopped", "exited", "still_working", "unknown"].includes(r.outcome) ? T("o." + r.outcome) : r.outcome }));
$("blocked").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-key]"); if (!b) return;
  act(() => post(termUrl("keys"), { keys: [b.dataset.key] })).then(poke);
});
$("m-keep").onclick = () => { const t = current(); closeMenu(); act(() => post(termUrl("keep"), { keep: !t.keep }), T(t.keep ? "t.keepOff" : "t.keepOn")); };
$("m-rename").onclick = () => {
  const t = current(); closeMenu(); if (!t) return;
  const d = $("rename-dlg"), input = $("rename-input");
  input.value = customName(t); input.placeholder = nameOf(t);
  const address = t.address;
  $("rename-form").onsubmit = (e) => {
    e.preventDefault(); d.close();
    const t2 = S.state?.terminals.find((x) => x.address === address); if (!t2) return;
    const v = input.value.trim();
    const labels = { "samaritan.name": v };
    for (const old of NAME_LABELS.slice(1)) if (t2.labels?.[old]) labels[old] = "";
    act(() => post(termUrl("label", address), { labels }), T(v ? "t.renamed" : "t.resetName"));
  };
  // the caret at the end, nothing selected: a selection brings up the browser's dictionary extensions
  d.showModal(); input.focus(); input.setSelectionRange(input.value.length, input.value.length);
};
$("rename-clear").onclick = () => { $("rename-input").value = ""; $("rename-input").focus(); };
$("m-facts").onclick = () => {
  const t = current(); closeMenu(); if (!t) return;
  const labels = Object.entries(t.labels ?? {}).map(([k, v]) => `${k}=${v}`).join("  ");
  const m = S.models.get(t.address);
  $("facts-title").textContent = nameOf(t);
  $("facts").innerHTML = [
    ["f.addr", t.address], ["f.agent", t.agent ? `${t.agent.name} (${t.status?.app ?? t.foreground?.name ?? "?"})` : "—"], ["f.model", m?.model ? `${m.model}${m.effort ? " · " + m.effort : ""}${m.id ? ` (${m.id})` : ""}` : "—"],
    ["f.state", status(stateOf(t))], ["f.turn", t.turn],
    ["f.dir", cwdOf(t)], ["f.fg", t.foreground ? `${t.foreground.name} (pid ${t.foreground.pid})` : "—"], ["f.pid", t.pid ?? "—"], ["f.size", `${t.cols}×${t.rows}`],
    ["f.cmd", (t.argv ?? []).join(" ")], ["f.keep", T(t.keep ? "on" : "off")], ["f.reported", T(t.reported ? "yes" : "no")], ["f.exit", t.state === "finished" ? `${t.reason ?? ""} ${t.exit_code ?? ""}`.trim() : "—"],
    ["f.created", t.created_ms ? new Date(t.created_ms).toLocaleString(window.i18n.locale, { hour12: false }) : "—"], ["f.labels", labels || "—"],
  ].map(([k, v]) => `<dt>${esc(T(k))}</dt><dd>${esc(v)}</dd>`).join("");
  $("facts-dlg").showModal();
};
$("m-copy").onclick = async () => { closeMenu(); try { await navigator.clipboard.writeText(S.text ?? ""); toast(T("t.copied")); } catch { toast(T("t.copyFail"), true); } };
$("m-kill").onclick = async () => {
  const t = current(); closeMenu(); if (!t) return;
  const address = t.address;
  if (await confirmDialog(T("kill.title"), T("kill.body", { addr: address, name: nameOf(t) }), T("kill.ok"))) act(() => post(termUrl("kill", address)), T("t.killed"));
};
$("m-rm").onclick = () => { closeMenu(); act(() => post(termUrl("rm")), T("t.removed")); };

// ---- composer ----
const ta = $("send-text");
function grow() { ta.style.height = "auto"; ta.style.height = Math.min(220, ta.scrollHeight) + "px"; const t = current(); $("send").disabled = !t || t.state !== "live" || !ta.value.trim(); }

const DRAFT_MAX = 4000;
/** an agent that says it is at its prompt: one that reports nothing yet may be showing a start-up menu */
const takesDraft = (t) => !!t?.agent && t.state === "live" && ["idle", "working", "done"].includes(t.status?.state);
const chars = (() => { const seg = new Intl.Segmenter(); return (s) => [...seg.segment(s)].map((x) => x.segment); })();
ta.addEventListener("input", grow);
ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && sends(e) && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); $("send").click(); } });
const bare = (text) => (text ?? "").replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 40) || (text ?? "").trim();
/** how many turns of the chat have this prompt */
const timesSaid = (text) => S.turns.filter((x) => bare(x.user) === bare(text)).length;
/** the message on its way stands under the chat until the agent's screen has it */
function renderSending() {
  const t = current(), m = t && viewOf(t) === "chat" ? S.sending.get(t.address) : null;
  const there = m && timesSaid(m.text) > m.said;
  $("sending").hidden = !m || there;
  if (m && !there) $("sending").firstElementChild.textContent = m.text;
}
$("send").onclick = async () => {
  const text = ta.value.trim(), t = current(); if (!text || !t) return;
  const force = $("send-force").checked;
  if (queues(t) && !(force && !S.sending.has(t.address))) { enqueue(t.address, text); return; }
  const mine = { text, said: timesSaid(text) };
  // hc answers only once the agent has taken the message, some seconds later: the page does not wait for that
  S.sending.set(t.address, mine); S.drafts.delete(t.address); ta.value = ""; $("send-force").checked = false; grow();
  S.stick = true; renderSending(); $("viewport").scrollTop = $("viewport").scrollHeight;
  let wait = 0;
  try {
    const started = (await post(termUrl("send", t.address), { text, force }))?.started !== false;
    if (!started) toast(T("t.sentNoStart"));
    poke(); wait = 1500;
  } catch (e) {
    // nothing was sent: the text comes back
    if (S.selected === t.address) { if (!ta.value.trim()) ta.value = text; } else if (!S.drafts.get(t.address)) S.drafts.set(t.address, text);
    if (/blocked|阻塞/i.test(e.message) && !force) toast(T("t.blockedHint"), true); else toast(e.message, true);
  }
  setTimeout(() => { if (S.sending.get(t.address) === mine) S.sending.delete(t.address); renderSending(); grow(); }, wait);
};
// ---- messages that wait until the agent is free: the server keeps them and sends them (queue.rs) ----
const queueOf = (t) => (t && S.state?.queues?.[t.address]) || null;
/** whether what is sent now waits: the agent works or asks, a message is on its way, or others wait already */
function queues(t) {
  if (!t?.agent || t.state !== "live") return false;
  const q = queueOf(t);
  return ["working", "blocked"].includes(stateOf(t)) || S.sending.has(t.address) || (!!q && !q.paused);
}
const askQueue = (address, body) => post(termUrl("queue", address), body);
async function enqueue(address, text) {
  S.drafts.delete(address); ta.value = ""; grow();
  try { await askQueue(address, { op: "add", text }); }
  catch (e) { if (S.selected === address && !ta.value.trim()) { ta.value = text; grow(); } else S.drafts.set(address, text); toast(e.message, true); }
}
let editing = null, queueHtml = "";
function stopEditing() { if (editing) clearInterval(editing.beat); editing = null; queueHtml = ""; }
function renderQueue() {
  const t = current(), q = queueOf(t);
  $("queue").hidden = !q;
  if (editing && (editing.address !== t?.address || !q?.items.some((x) => x.id === editing.id && !x.sending))) {
    // another terminal was picked, or the message is gone: it is not held any longer
    askQueue(editing.address, { op: "hold", id: editing.id, on: false }).catch(() => {}); stopEditing();
  }
  if (!q) { queueHtml = ""; $("queue-items").replaceChildren(); return; }
  $("queue-count").textContent = T("queue.count", { n: q.items.length });
  const note = q.error ? (q.error === "unsure" ? T("queue.unsure") : T("queue.failed", { e: q.error })) : T(q.paused ? "queue.paused" : stateOf(t) === "blocked" ? "queue.blocked" : "queue.next");
  $("queue-note").textContent = $("queue-note").title = note;
  $("queue").classList.toggle("paused", q.paused);
  $("queue-pause").textContent = T(q.paused ? "queue.resume" : "queue.pause"); $("queue-pause").hidden = t.state !== "live";
  // the message being edited keeps its field
  if (editing) return;
  const act = (op, icon) => `<button type="button" class="icon-button" data-queue="${op}" title="${esc(T("queue." + op))}" aria-label="${esc(T("queue." + op))}"><svg class="i"><use href="#i-${icon}"/></svg></button>`;
  const html = q.items.map((x, i) => `<li data-id="${x.id}"${x.sending ? ' class="going"' : ""}><span class="n">${i + 1}</span><span class="p">${esc(x.text)}</span>`
    + (x.sending ? `<small>${esc(T("t.sending"))}</small>` : `<span class="acts">${t.state === "live" ? act("now", "send") : ""}${act("edit", "edit")}${act("drop", "trash")}</span>`) + `</li>`).join("");
  if (html !== queueHtml) { queueHtml = html; $("queue-items").innerHTML = html; }
}
$("queue-pause").onclick = () => { const t = current(), q = queueOf(t); if (q) act(() => askQueue(t.address, { op: "pause", on: !q.paused })); };
$("queue-items").addEventListener("click", (e) => {
  const b = e.target.closest("[data-queue]"), t = current(); if (!b || !t) return;
  const li = b.closest("li"), id = Number(li.dataset.id), op = b.dataset.queue;
  if (op === "edit") editQueued(t.address, id, li);
  else act(() => askQueue(t.address, { op, id }));
});
function editQueued(address, id, li) {
  const item = S.state.queues?.[address]?.items.find((x) => x.id === id); if (!item || editing) return;
  const hold = (on) => askQueue(address, { op: "hold", id, on });
  hold(true).catch(() => {});
  editing = { address, id, beat: setInterval(() => hold(true).catch(() => {}), 60_000) };
  const field = document.createElement("textarea"); field.value = item.text; field.spellcheck = false;
  const button = (key, main) => { const x = document.createElement("button"); x.type = "button"; x.className = main ? "btn primary" : "btn"; x.textContent = T(key); return x; };
  const cancel = button("cancel"), save = button("save", true), row = document.createElement("div"); row.className = "edit-acts"; row.append(cancel, save);
  li.className = "editing"; li.replaceChildren(field, row);
  const size = () => { field.style.height = "auto"; field.style.height = Math.min(220, field.scrollHeight) + "px"; }; size();
  field.focus(); field.setSelectionRange(field.value.length, field.value.length);
  field.addEventListener("input", size);
  cancel.onclick = () => { hold(false).catch(() => {}); stopEditing(); renderQueue(); };
  save.onclick = async () => {
    const text = field.value.trim(); if (!text) return;
    if (await act(() => askQueue(address, { op: "edit", id, text })) === undefined) return;
    const now = S.state.queues?.[address]?.items.find((x) => x.id === id); if (now) now.text = text;
    if (editing?.id === id) { stopEditing(); renderQueue(); }
  };
  field.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.stopPropagation(); cancel.click(); } else if (e.key === "Enter" && sends(e)) { e.preventDefault(); save.click(); }
  });
}
const linesInput = $("lines"), steps = [...document.querySelectorAll(".steps button")];
let linesTimer = 0;
function setLines(n, wait = 0) {
  S.lines = Math.min(2000, Math.max(0, Math.round(n) || 0)); linesInput.value = S.lines; store.set("lines", S.lines);
  for (const b of steps) b.disabled = b.dataset.step > 0 ? S.lines >= 2000 : S.lines <= 0;
  // several clicks in a row ask for the screen once
  clearTimeout(linesTimer); linesTimer = setTimeout(syncLink, wait);
}
linesInput.addEventListener("change", () => setLines(Number(linesInput.value), 400));
for (const b of steps) b.onclick = (e) => { e.preventDefault(); const d = +b.dataset.step; setLines(d > 0 ? Math.floor(S.lines / 100) * 100 + 100 : Math.ceil(S.lines / 100) * 100 - 100, 400); };
linesInput.value = S.lines; for (const b of steps) b.disabled = b.dataset.step > 0 ? S.lines >= 2000 : S.lines <= 0;

// ---- new agent ----
function openDialog() {
  const catalog = S.state?.catalog ?? [];
  $("f-agent").innerHTML = catalog.map((a) => `<option value="${esc(a.bin)}"${a.path ? "" : " disabled"}>${esc(a.name)}${a.path ? "" : esc(T("new.notInstalled"))}</option>`).join("") + `<option value="__shell">${esc(T("new.shell"))}</option><option value="__custom">${esc(T("new.custom"))}</option>`;
  const installed = catalog.find((a) => a.path); $("f-agent").value = installed?.bin ?? "__shell";
  const cwds = [...new Set((S.state?.terminals ?? []).map((t) => cwdOf(t)).filter(Boolean))];
  $("cwds").innerHTML = cwds.map((c) => `<option value="${esc(c)}">`).join("");
  const t = current(); if (!$("f-cwd").value) $("f-cwd").value = (t && cwdOf(t)) || cwds[0] || "";
  // a terminal alone has no one to read a first message
  const fields = () => { const pick = $("f-agent").value; $("f-cmd-field").hidden = pick !== "__custom"; $("f-msg-field").hidden = pick === "__shell"; };
  $("f-agent").onchange = fields; fields();
  $("dlg").showModal(); $("f-name").focus();
}
$("new").onclick = openDialog;
$("dlg-cancel").onclick = () => $("dlg").close();
$("dlg-form").onsubmit = async (e) => {
  e.preventDefault();
  const pick = $("f-agent").value, shell = pick === "__shell";
  const argv = pick === "__custom" ? $("f-cmd").value.trim().split(/\s+/).filter(Boolean) : [pick];
  if (!argv.length) return toast(T("t.needCmd"), true);
  const cwd = $("f-cwd").value.trim(); if (!cwd) return toast(T("t.needDir"), true);
  $("dlg-ok").disabled = true; $("dlg-ok").textContent = T("new.starting");
  try {
    const r = await post("/api/run", { ...(shell ? { shell } : { argv }), cwd, label: $("f-name").value.trim(), message: shell ? "" : $("f-msg").value.trim() });
    $("dlg").close(); $("f-msg").value = ""; $("f-name").value = "";
    toast(T("t.started", { a: r.address }));
    const wait = setInterval(() => { if (S.state?.terminals.some((x) => x.address === r.address)) { clearInterval(wait); select(r.address); } }, 150);
    setTimeout(() => clearInterval(wait), 5000);
  } catch (err) { toast(err.message, true); }
  finally { $("dlg-ok").disabled = false; $("dlg-ok").textContent = T("new.start"); }
};

window.i18n.applyI18n();
renderName(); renderSide();
renderUsage();
try { const last = JSON.parse(store.get("last", "null")); if (last?.state) { S.state = last.state; onState(); } if (last?.usage) onUsage({ usage: last.usage, error: null }); } catch { /* the server tells it */ }
try { const place = JSON.parse(sessionStorage.getItem("samaritan.place")); sessionStorage.removeItem("samaritan.place"); if (place && S.state) { if (place.view) S.view.set(place.address, place.view); select(place.address); } } catch { /* nothing was open */ }
connect(window.LIVE);
loadMd();
