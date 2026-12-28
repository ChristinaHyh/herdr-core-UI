// Looks only: opens every live agent's chat and terminal, types and sends nothing, creates no terminal.
//   node tests/check.mjs [folder for pictures]      P=<port> (8623)
// Chat: history reaches the first turn, no prompt or answer twice. Layout: nothing wider than the window,
// in every theme, language and width. Exit code 1 when something is wrong.
import { chromium } from "playwright-core";
const P = process.env.P || 8623, U = `http://127.0.0.1:${P}`, shots = process.argv[2], sl = (n) => new Promise((r) => setTimeout(r, n));
let wrong = 0; const bad = (...a) => { wrong++; console.log("  WRONG", ...a); };
const health = await (await fetch(U + "/api/health")).json(); console.log("health", JSON.stringify(health)); if (!health.ok) bad("the core does not answer");
const { usage } = await (await fetch(U + "/api/usage")).json();
for (const p of usage?.providers ?? []) { console.log("limits", p.id, p.windows.length, "windows", p.problem ?? ""); if (p.problem) bad("limits of", p.id, JSON.stringify(p.problem)); }

const b = await chromium.launch(), ctx = await b.newContext({ viewport: { width: 1500, height: 900 } }), q = await ctx.newPage();
q.on("pageerror", (e) => bad("page error", e.stack)); q.on("console", (m) => m.type() === "error" && bad("console", m.text()));
try {
  await q.goto(U); await q.waitForFunction(() => S.quiet && warming === null, null, { timeout: 60000 });
  const open = (a, view) => q.evaluate(([a, view]) => { S.view.set(a, view); S.selected = null; document.querySelector(`.row[data-address="${a}"]`).click(); }, [a, view]);
  const list = await q.evaluate(() => S.state.terminals.filter((t) => t.state === "live").map((t) => [t.address, t.agent?.id ?? "shell"]));
  for (const [a, agent] of list) {
    await open(a, "chat"); await sl(1500);
    for (let i = 0; i < 60; i++) { if (await q.evaluate(() => { const v = document.getElementById("viewport"), done = !S.turns.base && v.scrollTop === 0; v.scrollTop = 0; return done; })) break; await sl(250); }
    const r = await q.evaluate(() => {
      const n = (s) => (s ?? "").replace(/[^\p{L}\p{N}]+/gu, ""), twice = [], seen = new Map();
      S.turns.forEach((t, i) => t.items.forEach((it) => { if (it.kind !== "assistant") return; const s = n(it.md ?? it.lines.map((l) => l.text).join("")); if (s.length < 30) return; if (seen.get(s) === i) twice.push(`turn ${i + 1}: ${s.slice(0, 40)}`); seen.set(s, i); }));
      const p = S.hist.get(S.selected)?.prompts;
      return { turns: S.turns.length, recorded: p?.length ?? null, base: S.turns.base ?? 0, noprompt: S.turns.filter((t) => !t.user).length, twice };
    });
    console.log("chat", a, agent, "turns", r.turns, "recorded", r.recorded);
    if (r.base) bad(a, "the first turn was not reached"); if (r.noprompt) bad(a, r.noprompt, "turns without a prompt");
    if (r.twice.length) bad(a, "answer twice", r.twice.join(" | ")); if (r.recorded != null && r.turns < r.recorded) bad(a, "fewer turns than recorded");
    if (shots) await q.screenshot({ path: `${shots}/chat-${a}.png` });
  }
  // cut off: past the edge of what is seen (a pill's border may hang a few pixels into the margin)
  const wide = async (what) => {
    const o = await q.evaluate(() => {
      const v = document.getElementById("viewport"), R = v.getBoundingClientRect().left + v.clientWidth, root = document.documentElement;
      const cut = [...v.querySelectorAll("*")].filter((e) => !e.closest(".katex") && e.getBoundingClientRect().right > R - 1).slice(0, 2).map((e) => `${e.tagName} +${(e.getBoundingClientRect().right - R).toFixed(1)} ${e.textContent.slice(0, 20)}`);
      return [...(root.scrollWidth > root.clientWidth ? ["page"] : []), ...(v.scrollWidth > v.clientWidth ? ["viewport"] : []), ...cut.filter((c) => !c.startsWith("DIV"))];
    });
    if (o.length) bad("too wide:", what, o.join(", "));
  };
  let looks = 0;
  for (const width of [1920, 1500, 1100, 800, 420]) for (const theme of ["light", "dark", "eye"]) for (const lang of ["zh", "en", "es"]) for (const side of ["open", "mini"]) {
    await q.setViewportSize({ width, height: 900 });
    const ok = await q.evaluate(([theme, lang, side]) => {
      // each click draws the buttons again: look every one up when it is its turn
      const pick = (sel) => { renderSettings(); document.querySelector(sel).click(); };
      pick(`[data-theme-pick="${theme}"]`); if (window.i18n.lang !== lang) pick(`[data-lang="${lang}"]`); if (mini() !== (side === "mini")) document.getElementById("side-toggle").click();
      const note = (S.notes.get(S.selected) ?? []).map((k) => T(k)).join(); if (note && !document.getElementById("snap-note").textContent.includes(T(S.notes.get(S.selected)[0]))) return false;
      return document.documentElement.dataset.pick === theme && window.i18n.lang === lang && mini() === (side === "mini");
    }, [theme, lang, side]);
    if (!ok) bad("could not set", theme, lang, side);
    await sl(450); await wide([width, theme, lang, side].join(" ")); looks++;
    if (shots && width === 1500 && ((lang === "zh" && side === "open") || (theme === "light" && lang === "es"))) await q.screenshot({ path: `${shots}/look-${theme}-${lang}-${side}.png` });
  }
  console.log("layout", looks, "combinations");
} finally { await b.close(); }
console.log(wrong ? `${wrong} WRONG` : "ALL RIGHT"); process.exit(wrong ? 1 : 0);
