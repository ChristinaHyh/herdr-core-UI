// The whole way through, over a link as slow as an SSH tunnel (230 ms, 13 KB/s). Creates one shell and one Claude Code,
// both named "throwaway-test" (they show in every open page and in hc), and removes them at the end. Sends no prompt to a model.
//   node tests/full.mjs      P=<port> (8623)
import net from "node:net"; import { chromium } from "playwright-core";
const P = +(process.env.P || 8623), U = `http://127.0.0.1:${P}`, BPS = 13000, ONE = 115, sl = (n) => new Promise((r) => setTimeout(r, n));
let wrong = 0, busy = 0, total = 0; const is = (what, ok, more = "") => { if (!ok) wrong++; console.log(ok ? "  ok   " : "  WRONG", what, more); };
// the slow link: bytes in strict order, or the page's one compressed stream breaks
const link = net.createServer((c) => {
  const u = net.connect(P, "127.0.0.1"), born = Date.now() + 2 * ONE; let q = Promise.resolve(); c.setNoDelay(); u.setNoDelay();
  c.on("data", (d) => setTimeout(() => u.writable && u.write(d), Math.max(ONE, born - Date.now())));
  u.on("data", (d) => { for (let i = 0; i < d.length; i += 1400) { const p = d.subarray(i, i + 1400); total += p.length; busy = Math.max(busy, Date.now()) + p.length / BPS * 1000; const at = busy + ONE; q = q.then(async () => { const w = at - Date.now(); if (w > 0) await sl(w); c.writable && c.write(p); }); } });
  for (const [a, b] of [[c, u], [u, c]]) { a.on("error", () => b.destroy()); a.on("close", () => setTimeout(() => b.destroy(), ONE * 2 + Math.max(0, busy - Date.now()))); }
});
await new Promise((r) => link.listen(0, "127.0.0.1", r));
const post = (u, b) => fetch(U + u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
// a folder Claude Code already trusts, or it asks about that instead of taking text
const CWD = process.env.CWD || new URL("../..", import.meta.url).pathname;
const made = [], make = async (argv) => { const a = (await post("/api/run", { argv, cwd: CWD, label: "throwaway-test" })).result.address; made.push(a); return a; };
const text = async (a) => (await (await fetch(`${U}/api/terminal/${a}/read?lines=60`)).json()).text;
let b;
try {
  const sh = await make(["bash", "--norc"]), cl = await make(["claude"]); await sl(5000);
  b = await chromium.launch({ args: [`--host-rules=MAP 127.0.0.1:${P} 127.0.0.1:${link.address().port}`] });
  const ctx = await b.newContext({ viewport: { width: 1920, height: 950 }, permissions: ["clipboard-read", "clipboard-write"] }), q = await ctx.newPage();
  q.on("pageerror", (e) => is("page error", false, e.stack)); q.on("console", (m) => m.type() === "error" && is("console", false, m.text()));
  const go = (a, view) => q.evaluate(([a, view]) => { S.view.set(a, view); S.selected = null; document.querySelector(`.row[data-address="${a}"]`).click(); }, [a, view]);
  let t = Date.now(); await q.goto(U, { waitUntil: "commit" }); await q.waitForFunction(() => document.querySelector(".row"), null, { timeout: 60000 }); is("first visit: list", Date.now() - t < 8000, `${Date.now() - t} ms`);
  await q.waitForFunction(() => S.quiet, null, { timeout: 120000 }); console.log("         first visit: everything", Date.now() - t, "ms", total, "B"); await sl(3500);
  total = 0; t = Date.now(); await q.reload({ waitUntil: "commit" }); await q.waitForFunction(() => document.querySelector(".row")); is("next visit: list", Date.now() - t < 1500, `${Date.now() - t} ms`);
  await q.waitForFunction(() => S.connected, null, { timeout: 30000 }); console.log("         next visit: connected", Date.now() - t, "ms"); await q.waitForFunction(() => S.quiet && warming === null, null, { timeout: 60000 });
  await go(sh, "term"); await sl(1500); await q.keyboard.type("echo 你好abc", { delay: 20 }); await sl(900);
  await q.evaluate(() => navigator.clipboard.writeText("-粘贴 pasted")); await q.keyboard.press("Control+v"); await sl(700); await q.keyboard.press("Enter"); await sl(900);
  is("terminal: typing, IME text, Ctrl+V", (await text(sh)).includes("\n你好abc-粘贴 pasted\n"));
  await q.keyboard.type("read -s x", { delay: 20 }); await sl(600); await q.keyboard.press("Enter"); await sl(600); await q.keyboard.type("secret", { delay: 20 });
  is("a password is not drawn", await q.evaluate(() => !document.querySelector(".xterm-echo:not([hidden])")?.innerText.includes("secret"))); await sl(900); await q.keyboard.press("Enter"); await sl(500);
  await go(cl, "term"); await sl(2500); await q.keyboard.type("hello 世界", { delay: 25 }); await sl(1500); { const s = await text(cl), ok = s.includes("hello 世界"); is("Claude Code's prompt takes the text", ok, ok ? "" : "\n" + s.trim().split("\n").slice(-15).join("\n")); } for (let i = 0; i < 8; i++) await q.keyboard.press("Backspace"); await sl(900);
  await go(sh, "chat"); await sl(1200); await q.locator("#send-text").fill("echo sent-$((5*5))"); await q.locator("#send").click(); await sl(60);
  is("sending: shown at once", (await q.locator("#sending").isVisible()) && (await q.locator("#send-text").inputValue()) === ""); await sl(9000);
  is("sending: arrived, bubble gone", (await text(sh)).includes("sent-25") && !(await q.locator("#sending").isVisible()));
} catch (e) { is("ran to the end", false, e.stack); }
finally {
  await b?.close(); for (const a of made) await post(`/api/terminal/${a}/kill`, {}); await sl(1500); for (const a of made) await post(`/api/terminal/${a}/rm`, {});
  let left = made; for (let i = 0; i < 20 && left.length; i++) { await sl(500); left = (await (await fetch(U + "/api/state")).json()).terminals.map((t) => t.address).filter((a) => made.includes(a)); }
  is("test terminals removed", !left.length, left.join(" "));
}
console.log(wrong ? `${wrong} WRONG` : "ALL RIGHT"); link.close(); process.exit(wrong ? 1 : 0);
