/* chat.js: an agent's terminal text, as `terminal.read` gives it, turned into a rendered conversation.
 *
 * parse(text, agentId)   the screen's lines -> blocks (a user prompt, an agent message, a tool call
 *                        with its output, a status line, the TUI's own chrome), by what each agent's
 *                        TUI draws: Claude Code, Codex, OpenCode and Antigravity each have a dialect.
 * turns(blocks)         blocks -> turns: a prompt, then what the agent said and ran until the next prompt.
 * toMarkdown(lines)     one message's lines -> Markdown again: wrapped lines joined, bullets and nested
 *                        lists rebuilt, tables and code blocks (drawn as text or behind a border) recognised.
 * render(el, text, agentId, { open })   draws the turns into el: Markdown through marked, code through
 *                        highlight.js, $…$ and $$…$$ through KaTeX.
 */
(function (global) {
  "use strict";

  /** the page's words in its language (i18n.js); the key itself when there is none */
  const T = (k, v) => (global.hcT ? global.hcT(k, v) : k);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;
  const CJK_PUNCT_OPEN = /^[，。、；：）」』！？…]/;
  const NBSP = /\u00a0/g;

  /** Display width: wide (CJK, emoji) characters count 2. */
  function dwidth(s) {
    let w = 0;
    for (const ch of s) {
      const c = ch.codePointAt(0);
      const wide = (c >= 0x1100 && c <= 0x115f) || c === 0x2329 || c === 0x232a || (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f)
        || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60)
        || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f) || (c >= 0x1f900 && c <= 0x1f9ff) || (c >= 0x20000 && c <= 0x3fffd);
      w += wide ? 2 : 1;
    }
    return w;
  }
  /** The characters of s that occupy display columns [from, to). */
  function dslice(s, from, to) {
    let out = "", w = 0;
    for (const ch of s) { const cw = dwidth(ch); if (w + cw > from && w < to) out += ch; w += cw; }
    return out.trim();
  }
  const leading = (s) => s.length - s.trimStart().length;
  const BLANK = { indent: 0, text: "" };

  /** Two lines of one paragraph as one: no space where the break cut CJK text, one space where it cut words. */
  function join(a, b) {
    if (!a) return b;
    const sep = CJK.test(a[a.length - 1]) || CJK_PUNCT_OPEN.test(b[0]) ? "" : " ";
    return a + sep + b;
  }

  // ---- blocks ---------------------------------------------------------------------------------

  function machine() {
    const blocks = [];
    let cur = null;
    return {
      blocks,
      get current() { return cur; },
      open(type) { cur = { type, lines: [] }; blocks.push(cur); return cur; },
      add(type, line) { if (!cur || cur.type !== type) this.open(type); cur.lines.push(line); },
      blank() { if (cur) cur.lines.push(BLANK); },
      skip() { cur = null; },
    };
  }
  const isLongRule = (t) => /^[─━═]{30,}$/.test(t);

  /** Drops the TUI's own chrome, rules that frame the screen, and the blank lines at every block's ends. */
  function finish(blocks) {
    const out = [];
    for (const b of blocks) {
      if (b.type === "chrome") continue;
      const lines = [];
      for (const l of b.lines) {
        if (l.text === "") { if (lines.length && lines[lines.length - 1].text !== "") lines.push(l); continue; }
        if (isLongRule(l.text)) continue;
        lines.push(l);
      }
      while (lines.length && lines[lines.length - 1].text === "") lines.pop();
      if (lines.length) out.push({ type: b.type, lines });
    }
    return out;
  }

  // ---- dialects -------------------------------------------------------------------------------

  /**
   * Claude Code: `● text` messages whose wrapped lines are indented 2; `● Tool(…)` with `⎿` output; `❯ prompt`
   * (`>` in a box in older versions); `✻ Worked for 1m · done` and `※ recap:` status lines; at the bottom the
   * composer between two rules, then the mode line: drawn by the TUI, not said by anyone.
   */
  function claude(lines) {
    const m = machine();
    let inBox = false, box = null, composer = false, survey = false;
    const lastPrompt = lines.findLastIndex((l, i) => /^[>❯]\s+\S/.test(l) && !isLongRule((lines[i - 1] ?? "").trim())); // the composer is no prompt
    lines.forEach((raw, i) => {
      if (composer) return;
      let indent = leading(raw), t = raw.trim().replace(NBSP, " ");
      if (!t) { survey = false; m.blank(); return; }
      if (survey || (survey = isSurvey(t, i, lines))) { m.skip(); return; }
      // a running tool's `●` blinks: without it the line is still the tool's, not more of what stands above
      if (indent === 2 && !inBox && !(lines[i - 1] ?? "").trim() && isDotless(t, i, lines, m.current?.type, i > lastPrompt)) { indent = 0; t = "● " + t; }
      if (inBox) {
        if (/^╰/.test(t)) { inBox = false; m.skip(); return; }
        const inner = t.replace(/^│/, "").replace(/│$/, "").trim().replace(/^>\s?/, "");
        if (inner) box.lines.push({ indent: 0, text: inner });
        return;
      }
      if (isLongRule(t)) {
        const next = (lines[i + 1] ?? "").trim();
        if (/^[>❯]/.test(next) || i >= lines.length - 6) composer = true;
        m.skip(); return;
      }
      if (/^╭[─╮]/.test(t)) { inBox = true; box = m.open("user"); return; }
      if (/^[▐▝▛▜█]{2,}|^∷|^⏵⏵|^⏸|^Dream even bigger|^(Earlier messages are saved|Tip:|Update available|Customize|Try "|Welcome back)/.test(t)) { m.skip(); return; }
      if (indent === 0 && /^[>❯]\s?/.test(t)) { m.open("user").lines.push({ indent: 0, text: t.replace(/^[>❯]\s?/, "") }); return; }
      if (m.current && m.current.type === "user" && indent >= 2 && indent <= 3) { m.current.lines.push({ indent: 0, text: t }); return; }
      if (indent === 0 && /^[✻✶✳✢·*] \S.* for \d/.test(t)) { m.open("meta").lines.push({ indent: 0, text: t.replace(/^\S\s/, "") }); m.skip(); return; }
      if (indent === 0 && /^※ recap:/.test(t)) { m.open("recap").lines.push({ indent: 0, text: t.replace(/^※ recap:\s*/, "") }); return; }
      if (m.current && m.current.type === "recap" && indent >= 2 && !/^⎿/.test(t)) { m.current.lines.push({ indent: 0, text: t }); return; }
      if (/^● /.test(t)) {
        const rest = t.slice(2).trim();
        if (CLAUDE_COUNT.test(rest) || isClaudeTool(rest, i, lines)) { m.open("tool").lines.push({ indent: 0, text: rest }); return; }
        m.open("assistant").lines.push({ indent: 0, text: rest });
        return;
      }
      if (/^[⎿]/.test(t) || /^(Read|Searched|Listed|Checked|Codeworded)\b.*\(ctrl\+o to expand\)|^…\s\+\d+ lines/.test(t)) { m.add("tool", { indent: 0, text: t }); return; }
      if (m.current && m.current.type === "tool") { m.current.lines.push({ indent: 0, text: t }); return; }
      if (m.current && m.current.type === "assistant") { m.current.lines.push({ indent: Math.max(0, indent - 2), text: t }); return; }
      m.open("chrome").lines.push({ indent, text: t });
    });
    return finish(m.blocks);
  }
  /** `● How is Claude doing this session? (optional)` over `1: Bad … 0: Dismiss`: the TUI asks, the model did not say it */
  function isSurvey(t, i, lines) {
    if (!/^(● )?[A-Z].*\?/.test(t)) return false;
    for (let k = 1; k <= 3; k++) { const l = (lines[i + k] ?? "").trim(); if (!l) return false; if (/^(1: .*)?0: Dismiss$/.test(l)) return true; }
    return false;
  }
  /** a tool's line while its blinking `●` is off; only the last turn has running tools */
  function isDotless(t, i, lines, above, running) {
    if (CLAUDE_COUNT.test(t)) return true;
    if (!running) return false;
    if (/^\S.* \(MCP\)(\(|$)/.test(t)) return true;
    return CLAUDE_CALL.test(t) && (above !== "assistant" || isClaudeTool(t, i, lines));
  }
  const CLAUDE_CALL = /^[A-Z][A-Za-z]*( [A-Z][a-z]+)?\(/;
  /** `Read 1 file (ctrl+o to expand)`, `Searching for 2 patterns…`: several calls told as one */
  const CLAUDE_COUNT = /^[A-Z][a-z]+\b.*(\(ctrl\+o to expand\)|\d+ [a-z ]+…)$/;
  /** `● Name(…)` whose call closes on this line or within the next few. */
  function isClaudeTool(rest, i, lines) {
    if (!CLAUDE_CALL.test(rest)) return false;
    if (/\)\s*$/.test(rest)) return true;
    for (let k = 1; k <= 8; k++) { const l = lines[i + k]; if (!l || !l.trim()) break; if (/\)\s*$/.test(l)) return true; }
    return false;
  }

  const CODEX_TOOL = /^(Explored|Ran|Edited|Added|Deleted|Moved|Patched|Created|Searched|Thought|Reasoning|Thinking|Listed|Called|Executed|Interpreted|Reviewed|Generated|Applied|Used|Started|Opened|Visited|Downloaded|Uploaded|Read|Wrote)\b/;
  /** Codex: `› prompt`; `• text` messages indented 2 (their bullets `•` too); `• Ran …` tools with `│` and `└`. */
  function codex(lines) {
    const m = machine();
    let banner = 0;
    for (const raw of lines) {
      const indent = leading(raw), t = raw.trim();
      if (!t) { m.blank(); continue; }
      if (banner > 0) { banner--; m.skip(); continue; }
      if (/^[←→↑↓] for /.test(t) || /· ~\/\S+ · /.test(t) || /^› Ask Codex to do anything/.test(t) || /^Tip: Press/.test(t) || /^>_ OpenAI Codex/.test(t)) {
        if (/^>_ OpenAI Codex/.test(t)) banner = 1;
        m.skip(); continue;
      }
      if (/^› /.test(t)) { m.open("user").lines.push({ indent: 0, text: t.replace(/^›\s?/, "") }); continue; }
      if (m.current && m.current.type === "user" && indent >= 2) { m.current.lines.push({ indent: 0, text: t }); continue; }
      if (/^Worked for /.test(t)) { m.open("meta").lines.push({ indent: 0, text: t }); continue; }
      if (indent === 0 && /^• /.test(t)) {
        const rest = t.slice(2).trim();
        if (CODEX_TOOL.test(rest)) { m.open("tool").lines.push({ indent: 0, text: rest }); continue; }
        m.open("assistant").lines.push({ indent: 0, text: rest });
        continue;
      }
      if (m.current && m.current.type === "tool") { m.current.lines.push({ indent: 0, text: t }); continue; }
      if (m.current && m.current.type === "assistant") { m.current.lines.push({ indent: Math.max(0, indent - 2), text: t }); continue; }
      m.open("chrome").lines.push({ indent, text: t });
    }
    return finish(m.blocks);
  }

  /** Antigravity: `> prompt`; messages indented 2; `● Ran …`, `○ Thought…` tools; long `────` rules frame the input. */
  function antigravity(all) {
    const m = machine(), lines = all.slice(0, antigravityInput(all));
    let skip = 0, hang = 0; // hang: the column the text after `⎿` stands in, while its output goes on
    for (const [i, raw] of lines.entries()) {
      const indent = leading(raw), t = raw.trim();
      if (!t) { m.blank(); continue; }
      // the further lines of an output (`/upgrade` prints an address there) are no answer
      if (hang && indent >= hang && m.current?.type === "tool") { m.current.lines.push({ indent: 0, text: t }); continue; }
      hang = /^⎿/.test(t) ? indent + /^⎿\s*/.exec(t)[0].length : 0;
      if (/^[▄▀]{2,}/.test(t) || /^Antigravity CLI/.test(t)) { skip = /^Antigravity CLI/.test(t) ? 3 : 0; m.skip(); continue; }
      if (skip > 0) { skip--; m.skip(); continue; }
      if (isLongRule(t) || /^\? for shortcuts/.test(t) || t === ">") { m.skip(); continue; }
      // a notice of the program's own (a new model, a tip): `┃` lines down to `┃ esc to dismiss`
      if (/^┃/.test(t)) { let k = i; while (/^\s*┃/.test(lines[k + 1] ?? "")) k++; if (/esc to dismiss$/.test(lines[k].trim())) { m.skip(); continue; } }
      if (/^> /.test(t)) { m.open("user").lines.push({ indent: 0, text: t.replace(/^>\s?/, "") }); continue; }
      if (m.current && m.current.type === "user" && indent >= 2 && !/^[⎿└│]/.test(t)) { m.current.lines.push({ indent: 0, text: t }); continue; }
      // `│` at a message's indent is a quote in the message (tool output hangs from `⎿`)
      if (/^│/.test(t) && indent <= 3 && !(m.current && m.current.type === "tool")) {
        const inner = t.replace(/^│\s?/, "");
        m.add("assistant", { indent: Math.max(0, leading(inner)), text: inner.trim(), quote: true });
        continue;
      }
      if (/^[⎿└│]/.test(t)) { m.add("tool", { indent: 0, text: t }); continue; }
      if (/^[○●▸]/.test(t) || /^…\s*\d+ more actions/.test(t) || /^(Thought|Thinking)\b.*\b(for|tokens)\b/.test(t)) { m.add("tool", { indent: 0, text: t.replace(/^[○●▸]\s?/, "") }); continue; }
      const rel = Math.max(0, indent - 2);
      if (m.current && m.current.type === "assistant") { m.current.lines.push({ indent: rel, text: t }); continue; }
      m.open("assistant").lines.push({ indent: rel, text: t });
    }
    return finish(m.blocks);
  }

  /**
   * Where Antigravity's input begins: the last two rules, equally wide, with `>` right under the first. What stands in it
   * is a hint or a draft, not a prompt that was sent, and below it is only the program's own footer.
   */
  function antigravityInput(lines) {
    const rule = (l) => isLongRule(l.trim()), end = lines.findLastIndex(rule);
    if (end < 1) return lines.length;
    const top = lines.slice(0, end).findLastIndex(rule);
    if (top < 0 || !/^>/.test(lines[top + 1]) || lines[top].trim().length !== lines[end].trim().length) return lines.length;
    if (lines.slice(top + 1, end).some((l) => /^\s*[○●▸⎿]/.test(l)) || lines.slice(end + 1).filter((l) => l.trim()).length > 8) return lines.length;
    return top;
  }

  /** OpenCode: `┃  prompt`; messages indented 5; `+ 2 commands, 1 edit` tool summaries; `Build · …` status. */
  function opencode(all) {
    const m = machine(), lines = all.slice(0, opencodeInput(all));
    let composer = false;
    for (const raw0 of lines) {
      const raw = stripRightPanel(raw0), indent = leading(raw), t = raw.trim();
      if (!t) { if (!composer) m.blank(); continue; }
      if (composer) continue;
      if (/╹[▀─]/.test(t)) { composer = true; m.skip(); continue; }
      // a prompt's bar stands at the left edge; one further in is a table's or a quotation's
      if (/^┃/.test(t) || (/^│/.test(t) && indent <= 3)) {
        const text = t.replace(/^[┃│]\s?/, "").trim();
        if (/^Build · /.test(text)) { m.skip(); continue; }
        if (!text) continue;
        // a long prompt goes on in the next line
        (m.current?.type === "user" ? m.current : m.open("user")).lines.push({ indent: 0, text });
        continue;
      }
      if (/^\+\s+\d+\s+(commands?|edits?|reads?|tools?|thoughts?|files?|searches?|patches?|writes?|tasks?|bash)\b/.test(t)) { m.add("tool", { indent: 0, text: t }); continue; }
      if (/^Build · /.test(t)) { m.add("meta", { indent: 0, text: t }); continue; }
      m.add("assistant", { indent: Math.max(0, indent - 5), text: t });
    }
    return finish(m.blocks);
  }
  /**
   * Where OpenCode's input begins: the `┃` lines that end in `╹▀▀▀`, a hint or a draft and no prompt that was sent.
   * Before the first prompt it stands in the middle of the screen, under the program's name: nothing there is a message.
   */
  function opencodeInput(lines) {
    const end = lines.findLastIndex((l) => /^\s*╹[▀─]/.test(l)); if (end < 0) return lines.length;
    let top = end; while (top > 0 && /^\s*┃/.test(lines[top - 1])) top--;
    const above = lines.slice(0, top);
    if (!above.some((l) => /^\s*┃/.test(l)) && (leading(lines[end]) > 8 || above.some((l) => /█▀▀█ █▀▀█ █▀▀█/.test(l)))) return 0;
    return top;
  }
  /** OpenCode draws a panel (session title, context use) at the right of its first rows: text that starts past column 120. */
  function stripRightPanel(raw) {
    const m = /\s{8,}(?=\S)/.exec(raw);
    if (!m) return raw;
    if (m.index >= 100) return "";
    const col = dwidth(raw.slice(0, m.index + m[0].length));
    return col >= 120 ? raw.slice(0, m.index) : raw;
  }

  /** Any other program: `>` or `›` lines are prompts and everything else text, so a chat is still a chat. */
  function generic(lines) {
    const m = machine();
    for (const raw of lines) {
      const indent = leading(raw), t = raw.trim();
      if (!t) { m.blank(); continue; }
      if (/^[>›❯]\s?/.test(t) && indent <= 2) { m.open("user").lines.push({ indent: 0, text: t.replace(/^[>›❯]\s?/, "") }); continue; }
      if (m.current && m.current.type === "user" && indent >= 2) { m.current.lines.push({ indent: 0, text: t }); continue; }
      m.add("assistant", { indent: 0, text: t });
    }
    return finish(m.blocks);
  }

  const DIALECTS = { claude, codex, opencode, agy: antigravity, generic };

  function parse(text, agentId) {
    return (DIALECTS[agentId] ?? DIALECTS.generic)(String(text ?? "").split("\n"));
  }

  // ---- turns ----------------------------------------------------------------------------------

  /** Blocks -> turns: each turn is a prompt (null before the first one) and the items that answered it. */
  function turns(blocks) {
    const out = [];
    let cur = null;
    const start = (user) => { cur = { user, items: [] }; out.push(cur); };
    for (const b of blocks) {
      if (b.type === "user") { start(b.lines.map((l) => l.text).reduce((a, t) => (a && isItem(t) ? a + "\n" + t : join(a, t)), "")); continue; }
      if (!cur) start(null);
      if (b.type === "assistant") cur.items.push({ kind: "assistant", lines: b.lines });
      else if (b.type === "tool") cur.items.push({ kind: "tool", lines: b.lines });
      else if (b.type === "recap") cur.items.push({ kind: "recap", text: b.lines.map((l) => l.text).reduce(join, "").replace(/\s*\(turn off recaps in \/config\)\s*$/, "") });
      else cur.items.push({ kind: "meta", text: b.lines.map((l) => l.text).join(" ") });
    }
    return out;
  }

  // ---- Markdown -------------------------------------------------------------------------------

  const BULLET = /^([-*•◦▪‣·]|[①-⑳]|\(?[a-zA-Z][.)]|[0-9]{1,3}[.)])\s+/;
  const HEADING = /^#{1,6}\s+\S/;
  const BORDER = /^[│┃▎▏▆┊╎╏]\s?/;
  const MD_ROW = /^\|.*\|$/;
  const isItem = (t) => BULLET.test(t);
  const isHr = (t) => /^([─━—═-]\s*){3,}$/.test(t) && dwidth(t) <= 60;
  const BLOCK_END = (x) => x.text === "" || isItem(x.text) || HEADING.test(x.text) || BORDER.test(x.text) || isHr(x.text) || x.indent >= 4 || MD_ROW.test(x.text);

  function normalizeItem(t) {
    return t.replace(BULLET, (b) => (/^[-*•◦▪‣·]/.test(b) ? "-" : b.replace(/\s+$/, "")) + " ");
  }

  function toMarkdown(lines) {
    const L = [];
    for (const l of lines) { if (l.text === "") { if (L.length && L[L.length - 1].text !== "") L.push(l); } else L.push({ indent: l.indent, text: l.text, quote: l.quote }); }
    while (L.length && L[L.length - 1].text === "") L.pop();
    const indents = [...new Set(L.filter((l) => isItem(l.text)).map((l) => l.indent))].sort((a, b) => a - b);
    const out = [];
    const push = (text, listItem) => {
      if (listItem && out.length && isItem(out[out.length - 1].replace(/^ +/, ""))) out[out.length - 1] += "\n" + text;
      else out.push(text);
    };
    let i = 0;
    while (i < L.length) {
      const l = L[i];
      if (l.text === "") { i++; continue; }
      if (l.quote) {
        // a quoted run is Markdown of its own, then quoted line by line
        let j = i; while (j < L.length && (L[j].quote || (L[j].text === "" && L[j + 1]?.quote))) j++;
        const inner = toMarkdown(L.slice(i, j).map((x) => ({ indent: x.indent, text: x.text })));
        push(inner.split("\n").map((x) => (x ? "> " + x : ">")).join("\n"));
        i = j; continue;
      }
      if (isTableRule(l.text) || (i + 1 < L.length && isTableRule(L[i + 1].text))) {
        const r = i + 1 < L.length && isTableRule(L[i + 1].text) && !isTableRule(l.text) ? readTable(L, i + 1) : readTable(L, i);
        if (r) { push(r.text); i = r.next; continue; }
      }
      if (isHr(l.text)) { push("---"); i++; continue; }
      if (HEADING.test(l.text)) { push(l.text); i++; continue; }
      if (MD_ROW.test(l.text)) { const r = run(L, i, (x) => MD_ROW.test(x.text)); push(r.map((x) => x.text).join("\n")); i += Math.max(1, r.length); continue; }
      if (BORDER.test(l.text)) {
        const r = run(L, i, (x) => BORDER.test(x.text));
        push(fence(dedent(r.map((x) => x.text.replace(BORDER, "")))));
        i += Math.max(1, r.length); continue;
      }
      if (l.indent >= 4 && !isItem(l.text)) {
        const r = run(L, i, (x) => x.indent >= 4 && !isItem(x.text));
        push(fence(dedent(r.map((x) => x.text))));
        i += Math.max(1, r.length); continue;
      }
      if (isItem(l.text)) {
        let text = normalizeItem(l.text), j = i + 1;
        while (j < L.length && !BLOCK_END(L[j])) text = join(text, L[j].text), j++;
        push("    ".repeat(Math.max(0, indents.indexOf(l.indent))) + text, true);
        i = j; continue;
      }
      const para = [l.text]; let j = i + 1;
      while (j < L.length && !BLOCK_END(L[j]) && !(j + 1 < L.length && isTableRule(L[j + 1].text))) para.push(L[j].text), j++;
      if (looksLikeCode(para)) push(fence(para));
      else { let text = para.reduce(join, ""); if (para.length === 1 && isSoftHeading(text)) text = "%%H%% " + text; push(text); }
      i = j;
    }
    return out.join("\n\n");
  }
  const run = (L, i, ok) => { const r = []; for (let j = i; j < L.length && ok(L[j]); j++) r.push(L[j]); return r; };
  const dedent = (texts) => { const min = Math.min(...texts.map(leading)); return texts.map((t) => t.slice(Number.isFinite(min) ? min : 0)); };
  const fence = (texts) => "```\n" + texts.join("\n").replace(/\n+$/, "") + "\n```";
  /** A short line of its own that ends no sentence: a heading the TUI drew without its `#` or bold. */
  function isSoftHeading(text) { return dwidth(text) <= 40 && !/[。！？!?.,，；;：:…)]$/.test(text) && !/https?:\/\/|\]\(/.test(text); }

  function codeScore(t) {
    let s = 0;
    if (CJK.test(t)) s -= 2;
    if (/^(git|python3?|pip3?|npm|npx|pnpm|yarn|bun|node|cargo|make|cmake|docker|kubectl|cd|ls|cat|echo|curl|wget|ssh|scp|sudo|systemctl|journalctl|sed|grep|awk|find|tar|unzip|mkdir|cp|mv|rm|touch|chmod|export|source|uv|conda|apt|brew|tailscale|hc|wg|ip|ps|kill|which|test|pytest|ruff|black|tsc|gcc|g\+\+)\s/.test(t)) s += 3;
    if (/^(\$|#|>)\s*\S/.test(t)) s += 2;
    if (/\b(import|from|def|class|function|const|let|var|return|if|else|for|while|try|catch|except|print|console|public|private|static|void|int|float|str|bool|new|async|await|type|interface|package|fn|impl|use|mod)\b/.test(t)) s += 2;
    if (/[=;{}]\s*$|^\s*[{}[\]]|=>|\(\)\s*(=>|\{)/.test(t)) s += 1;
    if (/[A-Za-z_]+\([^)]*\)/.test(t) && /[=_"']/.test(t)) s += 1;
    if (/^\s*[-–—]{1,2}[\w-]+/.test(t)) s += 1;
    if (/^\w+[\w.-]*\s*[:=]\s*\S/.test(t)) s += 1;
    return s;
  }
  /** A paragraph that reads as a command or code: the TUI drew a code block as plain text. */
  function looksLikeCode(para) {
    const scores = para.map(codeScore);
    return para.length <= 2 ? scores.every((s) => s >= 3) : scores.filter((s) => s >= 2).length >= Math.ceil(para.length * 0.6);
  }

  // ---- tables drawn as boxes ------------------------------------------------------------------

  const RULE_CHARS = "━─═";
  /** A rule between table columns (`━━━  ━━━`, `├───┼───┤`, `┌───┬───┐`): the columns' spans in display columns, else null. */
  function ruleSpans(t) {
    if (!/^[─━═├┬┤┌┐└┘┴┼╞╪╡╒╤╕╘╧╛╟╫╢╔╦╗╚╩╝╠╬╣|+=:\s-]+$/.test(t)) return null;
    const spans = []; let start = -1, w = 0;
    for (const ch of t) {
      if (RULE_CHARS.includes(ch)) { if (start < 0) start = w; }
      else if (start >= 0) { spans.push([start, w]); start = -1; }
      w += dwidth(ch);
    }
    if (start >= 0) spans.push([start, w]);
    return spans.length >= 2 && spans.every(([, b], n) => b - spans[n][0] >= 2) ? spans : null;
  }
  const isTableRule = (t) => ruleSpans(t) !== null;
  const isRow = (l) => l && l.text !== "" && !isItem(l.text) && !HEADING.test(l.text) && !isTableRule(l.text) && !/^[┃]/.test(l.text);

  /** The rows around the rule at L[r], cut by the rule's spans, as a Markdown table; null when there is no row. */
  function readTable(L, r) {
    const spans = ruleSpans(L[r].text); if (!spans) return null;
    const cells = (l) => spans.map(([a, b], n) => dslice(l.text, n === 0 ? 0 : a - 1, n === spans.length - 1 ? Infinity : b + 1).replace(/^[│|]+|[│|]+$/g, "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim());
    const rows = [];
    let first = r;
    if (isRow(L[r - 1])) { rows.push(cells(L[r - 1])); first = r - 1; }
    let k = r + 1;
    while (k < L.length) { if (isTableRule(L[k].text)) { k++; continue; } if (!isRow(L[k])) break; rows.push(cells(L[k])); k++; }
    if (!rows.length) return null;
    const head = rows.length > 1 ? rows[0] : rows[0].map(() => "");
    const body = rows.length > 1 ? rows.slice(1) : [rows[0]];
    return { next: k, text: `| ${head.join(" | ")} |\n| ${head.map(() => "---").join(" | ")} |\n${body.map((row) => `| ${row.join(" | ")} |`).join("\n")}` };
  }

  // ---- rendering ------------------------------------------------------------------------------

  const AUTO = ["bash", "python", "javascript", "typescript", "json", "yaml", "xml", "html", "css", "sql", "c", "cpp", "java", "go", "rust", "diff", "ini", "markdown", "plaintext"];

  function codeBlock(code, lang) {
    const hljs = global.hljs;
    let language = String(lang ?? "").trim().toLowerCase(), html = null, detected = language;
    if (hljs) {
      if (language && hljs.getLanguage(language)) html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
      else {
        const one = !code.includes("\n") && codeScore(code.trim()) >= 3;
        const r = one ? hljs.highlight(code, { language: "bash" }) : hljs.highlightAuto(code, AUTO);
        html = r.value; detected = r.language ?? (one ? "bash" : "");
      }
    }
    return { html: html ?? esc(code), language: detected || "" };
  }

  function makeRenderer() {
    const renderer = new global.marked.Renderer();
    renderer.code = ({ text, lang }) => { const b = codeBlock(text, lang); return `<div class="codeblock"><div class="codeblock-head"><span>${esc(b.language || "text")}</span><button type="button" class="copy" title="${esc(T("chat.copyCode"))}">${esc(T("chat.copy"))}</button></div><pre><code class="hljs">${b.html}</code></pre></div>`; };
    // the agent's own HTML is shown as the text it typed, never run
    renderer.html = ({ text, block }) => (block ? `<p>${esc(text)}</p>` : esc(text));
    // only the web is linked: a file link (agents write many) or any other scheme shows its text, the target on hover
    renderer.link = function ({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      if (!/^(?:https?:|mailto:)/i.test(href)) return `<span class="ref" title="${esc(href)}">${text}</span>`;
      return `<a href="${esc(href)}" target="_blank" rel="noopener"${title ? ` title="${esc(title)}"` : ""}>${text}</a>`;
    };
    // an image is named, never fetched
    renderer.image = ({ href, text }) => `<span class="ref" title="${esc(href)}">${esc(text || href)}</span>`;
    return renderer;
  }
  let renderer = null;

  /** `$…$`, `$$…$$`, `\(…\)` and `\[…\]` outside code become tokens, so Markdown leaves the formula alone. */
  function extractMath(md) {
    const store = [];
    const tok = (tex, display) => { store.push({ tex: tex.trim(), display }); return `MJX${store.length - 1}XJM`; };
    const text = (s) => s
      .replace(/(?<!\\)\$\$([\s\S]+?)\$\$/g, (_, t) => tok(t, true))
      .replace(/(?<!\\)\\\[([\s\S]+?)\\\]/g, (_, t) => tok(t, true))
      .replace(/(?<!\\)\\\(([\s\S]+?)\\\)/g, (_, t) => tok(t, false))
      // inline: no space just inside either `$`, no word or `$` just outside ("US$5", "$5 to $10" stay text)
      .replace(/(?<![\\$\w])\$(?![\s$])([^$\n]*?[^\s\\$]|[^\s\\$])\$(?![\d$\w])/g, (_, t) => tok(t, false));
    let out = "", last = 0;
    const re = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g;
    for (let m = re.exec(md); m; m = re.exec(md)) { out += text(md.slice(last, m.index)) + m[0]; last = m.index + m[0].length; }
    return { md: out + text(md.slice(last)), store };
  }

  /** Rendered Markdown by its source: a screen read every second or two repeats almost all of its messages. */
  const mdCache = new Map();
  const MD_CACHE_MAX = 600;

  function renderMarkdown(md) {
    const hit = mdCache.get(md);
    if (hit !== undefined) { mdCache.delete(md); mdCache.set(md, hit); return hit; }
    const html = renderMarkdownUncached(md);
    // only a result made with every library loaded is kept: one made before they loaded is plain text
    if (global.marked && global.hljs && (global.katex || !/MJX\d|\$|\\[(\[]/.test(md))) {
      mdCache.set(md, html);
      if (mdCache.size > MD_CACHE_MAX) mdCache.delete(mdCache.keys().next().value);
    }
    return html;
  }

  function renderMarkdownUncached(md) {
    if (!global.marked) return `<p>${esc(md)}</p>`;
    renderer ??= makeRenderer();
    const { md: prepared, store } = extractMath(md);
    let html = global.marked.parse(prepared, { gfm: true, breaks: false, renderer });
    html = html.replace(/MJX(\d+)XJM/g, (_, n) => {
      const k = store[Number(n)]; if (!k) return "";
      if (global.katex) { try { return global.katex.renderToString(k.tex, { displayMode: k.display, throwOnError: false, output: "html" }); } catch { /* shown as text */ } }
      if (!global.hcChat.wantsMath) { global.hcChat.wantsMath = true; global.hcChat.onMath?.(); }
      return esc(k.display ? `$$${k.tex}$$` : `$${k.tex}$`);
    });
    return html
      .replace(/<p>%%H%% /g, '<p class="soft-h">')
      .replace(/<table>/g, '<div class="tbl"><table>').replace(/<\/table>/g, "</table></div>");
  }

  function toolHtml(lines) {
    const [first, ...rest] = lines.map((l) => l.text);
    const body = rest.join("\n").trim();
    if (!body) return `<div class="tool-line"><span class="tool-sum">${esc(first)}</span></div>`;
    const key = `${first}\n${body.slice(0, 80)}`;
    return `<details class="tool" data-key="${esc(key)}"><summary><span class="tool-sum">${esc(first)}</span><span class="tool-count">${esc(T("chat.lines", { n: rest.length }))}</span></summary><pre>${esc(body)}</pre></details>`;
  }

  // ---- the agent's own Markdown in place of its drawn copy ----
  const letters = (s) => s.normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  /** what of Markdown reaches the screen: a link's text without its target, a formula without its commands */
  const drawn = (md) => md.replace(/\]\([^()\s]*(?:\([^()]*\)[^()\s]*)*\)/g, "]").replace(/^(\s*`{3,})\S*/gm, "$1").replace(/\\[a-zA-Z]+/g, "");
  const grams = (s) => { const m = new Map(); for (let i = 0; i + 2 < s.length; i++) { const g = s.slice(i, i + 3); m.set(g, (m.get(g) ?? 0) + 1); } return m; };
  /** how much of two texts' letters agree, 0 to 1 (Dice over three-letter runs) */
  function alike(a, b) {
    let both = 0; for (const [g, n] of a.map) both += Math.min(n, b.map.get(g) ?? 0);
    return (2 * both) / Math.max(1, a.norm.length - 2 + b.norm.length - 2);
  }
  /** The recorded answers, ready to be matched; `messages` oldest first. */
  function sources(messages) {
    return { total: messages.length, list: messages.map((md, at) => ({ md, at, norm: letters(drawn(md)), map: null })).filter((s) => s.norm), found: new Map() };
  }
  /**
   * The recorded answer a drawn one is, or null: the same letters, else (a formula or a table is drawn in
   * other characters, or its columns wrapped) nearly the same runs of them. An answer whose beginning has
   * scrolled off is its own ending.
   */
  function sourceOf(src, lines, first) {
    const norm = letters(lines.map((l) => l.text).join(""));
    if (!src || !norm) return null;
    const key = (first ? "1" : "0") + norm;
    if (src.found.has(key)) return src.found.get(key);
    let hit = null;
    for (let i = src.list.length - 1; i >= 0 && !hit; i--) if (src.list[i].norm === norm) hit = src.list[i];
    if (!hit && norm.length >= 12) {
      const me = { norm, map: grams(norm) }; let best = 0.75;
      for (const s of src.list) {
        const ratio = norm.length / s.norm.length;
        if (first && norm.length >= 30 && s.norm.endsWith(norm.slice(-200)) && ratio < 1) { hit = s; break; }
        if (ratio < 0.7 || ratio > 1.4) continue;
        s.map ??= grams(s.norm);
        const score = alike(me, s); if (score >= best) { best = score; hit = s; }
      }
    }
    const md = hit?.md ?? null; src.found.set(key, md);
    return md;
  }

  /**
   * Puts the recorded Markdown on each answer of a turn. Antigravity draws tables without an outer border,
   * which read as output between pieces of the answer: there a run of pieces is matched as one, loosely.
   */
  function sourced(items, src, agentId, first) {
    if (!src) return items;
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "assistant") { out.push(it); continue; }
      let md = sourceOf(src, it.lines, first && i === 0), to = i;
      if (!md) {
        // cut in pieces that read on, letter for letter, to the end of one recorded answer
        const text = (x) => letters(x.lines ? x.lines.map((l) => l.text).join("") : x.text ?? "");
        const head = text(it), whole = head.length >= 20 ? src.list.findLast((x) => x.norm.startsWith(head)) : null;
        if (whole) {
          let sum = head, j = i;
          while (j + 1 < items.length && whole.norm.startsWith(sum + text(items[j + 1]))) sum += text(items[++j]);
          if (sum.length >= whole.norm.length * 0.97) { md = whole.md; to = j; }
        }
      }
      if (!md && agentId === "agy") {
        for (let j = Math.min(items.length - 1, i + 40); j > i && !md; j--) {
          if (items.slice(i, j + 1).some((x) => !x.lines)) continue;
          md = sourceOf(src, items.slice(i, j + 1).flatMap((x) => x.lines), first && i === 0); if (md) to = j;
        }
      }
      out.push(md ? { ...it, md } : it); i = to;
    }
    return out;
  }

  function itemHtml(it) {
    return it.kind === "assistant" ? `<div class="msg assistant md">${renderMarkdown(it.md ?? toMarkdown(it.lines))}</div>`
      : it.kind === "recap" ? `<div class="recap"><b>${esc(T("chat.recap"))}</b>${esc(it.text)}</div>` : `<div class="meta">${esc(it.text)}</div>`;
  }
  /** Two or more tool calls in a row fold into one group: the conversation reads as what was said. */
  function itemsHtml(items) {
    let out = "", tools = [];
    const flush = () => {
      if (!tools.length) return;
      if (tools.length === 1) out += `<div class="tools">${toolHtml(tools[0].lines)}</div>`;
      else {
        const key = `group:${tools[0].lines[0].text}:${tools.length}`;
        const last = tools[tools.length - 1].lines[0].text;
        out += `<details class="tools-group" data-key="${esc(key)}"><summary><span class="tg-count">${esc(T("chat.tools", { n: tools.length }))}</span><span class="tg-last">${esc(last)}</span></summary><div class="tools">${tools.map((t) => toolHtml(t.lines)).join("")}</div></details>`;
      }
      tools = [];
    };
    for (const it of items) {
      if (it.kind === "tool") { tools.push(it); continue; }
      flush(); out += itemHtml(it);
    }
    flush();
    return out;
  }

  /** `brief`: only the answer a turn ended with; what led to it folds into one line above it. */
  function turnHtml(t, i, { brief, live }) {
    const user = t.user ? `<div class="msg user">${esc(t.user)}</div>` : "";
    if (!brief) return user + itemsHtml(t.items);
    let end = t.items.length - 1;
    while (end >= 0 && t.items[end].kind !== "assistant") end--;
    let from = end;
    while (from > 0 && t.items[from - 1].kind === "assistant") from--;
    const answer = end < 0 ? [] : t.items.slice(from, end + 1), rest = t.items.filter((it) => !answer.includes(it));
    const tools = rest.filter((it) => it.kind === "tool"), said = rest.filter((it) => it.kind === "assistant").length;
    let line = "";
    if (tools.length || said || live) {
      const what = [tools.length ? T("chat.tools", { n: tools.length }) : "", said ? T("chat.notes", { n: said }) : ""].filter(Boolean).join(" · ");
      const now = live && tools.length ? `<span class="tg-last">${esc(tools[tools.length - 1].lines[0].text)}</span>` : "";
      line = `<details class="process${live ? " live" : ""}" data-key="process:${i}"><summary><span class="tg-count">${esc(T(live ? "chat.working" : "chat.process"))}</span><span class="pc">${esc(what)}</span>${now}</summary><div class="process-body">${itemsHtml(rest)}</div></details>`;
    }
    return user + line + answer.map(itemHtml).join("");
  }

  /**
   * Draws the conversation in `text` into el, touching only the turns that changed: a turn's element
   * is kept while its HTML is the same, so a poll that finds one new line redraws one turn. The
   * `<details>` a person opened stay open (`open`, a Set of their keys, is kept by the caller).
   * Returns the turns drawn (an empty list when there is nothing to chat about); each turn's element
   * carries `data-turn` = its index, for the turn list to jump to.
   */
  /** Makes `old` read as `next` by replacing only what differs: a growing answer keeps its drawn paragraphs (and what is selected in them). */
  function patch(old, next, depth) {
    const a = [...old.childNodes], b = [...next.childNodes];
    for (let i = 0; i < b.length; i++) {
      if (!a[i]) { old.appendChild(b[i]); continue; }
      if (a[i].isEqualNode(b[i])) continue;
      const same = depth > 0 && a[i].nodeType === 1 && b[i].nodeType === 1 && a[i].cloneNode(false).isEqualNode(b[i].cloneNode(false));
      if (same) patch(a[i], b[i], depth - 1); else old.replaceChild(b[i], a[i]);
    }
    for (let i = b.length; i < a.length; i++) a[i].remove();
  }

  // ---- the whole conversation: the agent's record, and the screen for what goes on now ----
  /** whether two prompts are one: a long one is cut in the list and wrapped on the screen; a command goes by its name */
  function samePrompt(a, b) {
    if (a.text[0] === "/" && b.text[0] === "/") return a.text.split(/\s/)[0] === b.text.split(/\s/)[0];
    const n = Math.min(a.norm.length, b.norm.length, 40);
    return n > 0 && (n >= 8 || a.norm.length === b.norm.length) && a.norm.slice(0, n) === b.norm.slice(0, n);
  }
  const promptOf = (text) => ({ text: text.trim(), norm: letters(text) });
  const said = (items) => items.filter((x) => x.kind === "assistant").length;
  /**
   * The turns of a conversation. A terminal is no record of one: it keeps a few hundred lines, and after a compaction
   * Claude Code draws old turns again and leaves prompts out. So the record says which turns there were, and
   * the screen's own turn is taken where it is whole; what goes on now comes from the screen.
   * `hist`: { prompts: [{ t, n, k }] of every recorded turn, turns: Map(number -> { user, items, n }) of those
   * fetched or once seen whole, base: the first turn drawn }. Sets on it `start`, the turn the screen starts in, and
   * `need`, [from, to) of the turns the screen has wrong. A turn not here yet is its prompt alone (`ghost`);
   * `part`: its beginning is not here yet.
   */
  function compose(text, agentId, { src = null, hist = null, live = false } = {}) {
    let ts = turns(parse(text, agentId));
    for (const [i, t] of ts.entries()) t.items = sourced(t.items, src, agentId, i === 0 && !t.user);
    ts.base = 0; if (hist) hist.start = hist.need = null;
    if (!hist?.prompts.length || !ts.length) return ts;
    const P = hist.prompts, last = P.length - 1;
    // which recorded turn each of the screen's is, by its prompt, from the end back
    let next = P.length;
    for (let j = ts.length - 1; j >= 0; j--) {
      const t = ts[j]; t.r = -1; if (!t.user) continue;
      const me = (t.prompt = promptOf(t.user));
      for (let r = next - 1; r >= 0; r--) if (samePrompt(me, (P[r].prompt ??= promptOf(P[r].t)))) { t.r = next = r; break; }
    }
    // drawn again further down
    ts = ts.filter((t, j) => !t.user || t.r >= 0 || !ts.some((x, k) => k > j && x.r >= 0 && samePrompt(t.prompt, x.prompt)));
    let p = -1; const j0 = ts.findIndex((t) => t.r >= 0);
    if (j0 >= 0) p = ts[j0].r - (ts[0].user ? 0 : 1);
    else {
      // no prompt on the screen: an answer on it tells the turn, by how many answers each has
      for (const it of ts.flatMap((t) => t.items)) {
        const hit = it.md && src?.list.findLast((x) => x.md === it.md); if (!hit) continue;
        let after = src.total - 1 - hit.at; p = last;
        while (p > 0 && after >= P[p].n) after -= P[p--].n;
        break;
      }
      if (p < 0 && agentId !== "opencode") p = last;
    }
    if (p < 0) { ts.base = 0; return ts; }
    if (!ts[0].user) { ts[0].r = p; ts[0].cut = true; }

    const cells = new Map(), extras = new Map(); let r = p;
    for (const t of ts) { if (t.r >= 0) cells.set((r = t.r), t); else extras.set(r, [...(extras.get(r) ?? []), t]); }
    // the screen's end belongs to the last recorded turn, unless a prompt not recorded yet stands there
    const tail = ts.at(-1).r >= 0 ? ts.at(-1).items : null;
    const need = [];
    // an answer drawn twice in one turn: the terminal was drawn again there
    const twice = (items) => { const seen = new Set(); return items.some((it) => { if (it.kind !== "assistant") return false; const s = letters(it.md ?? it.lines.map((l) => l.text).join("")); return s.length >= 30 && (seen.has(s) || !seen.add(s)); }); };
    const cell = (r) => {
      const t = cells.get(r), had = hist.turns.get(r), title = P[r];
      const next = [...cells.keys()].find((k) => k > r);
      const n = t ? said(t.items) : 0;
      const again = t && twice(t.items), whole = t && !t.cut && !again && (r === last ? true : next === r + 1) && n >= title.n * 0.6 && n <= title.n * 1.3 + 1;
      if (whole) { if (!had || had.seen) hist.turns.set(r, { user: t.user, items: t.items, n: title.n, seen: true }); return t; }
      const user = had?.user || t?.user || title.t;
      if (r < last || !tail) {
        if (had && (had.n >= title.n)) return { user, items: had.items };
        if (t?.cut && !again) return { user, items: t.items, part: true };
        need.push(r); return t ? { user, items: t.items } : { user, items: [], ghost: title };
      }
      if (!had) { if (t?.cut && !again) return { user, items: t.items, part: true }; need.push(r); return { user, items: t ? tail : [], ...(t ? {} : { ghost: title }) }; }
      // the record up to the last answer both have, then what the screen has after it
      const j = tail.findLastIndex((it) => it.md && had.items.some((x) => x.md === it.md));
      if (j >= 0) {
        const items = [...had.items.slice(0, had.items.findLastIndex((x) => x.md === tail[j].md) + 1), ...tail.slice(j + 1)];
        hist.turns.set(r, { user, items, n: Math.max(had.n, said(items)) });
        return { user, items };
      }
      if (had.n < title.n) need.push(r);
      return { user, items: had.n && live ? [...had.items.slice(0, had.items.findLastIndex((x) => x.kind === "assistant") + 1), ...tail.slice(tail.findLastIndex((x) => x.md) + 1)] : had.items };
    };
    let base = p; while (base > Math.min(hist.base ?? p, p) && hist.turns.has(base - 1)) base--;
    const out = [];
    for (let r = 0; r <= last; r++) {
      if (r < base) out.push({ user: P[r].t, items: [], ghost: P[r] }); else if (r < p) out.push(hist.turns.get(r)); else out.push(cell(r));
      out.push(...(extras.get(r) ?? []));
    }
    hist.start = p; hist.need = need.length ? [Math.min(...need), Math.max(...need) + 1] : null;
    out.base = base;
    return out;
  }
  /** a recorded turn as the server sends it, in the form the screen's are read into */
  const recorded = (t) => ({ user: t.user, n: t.items.filter((x) => x[0] === "t").length,
    items: t.items.map(([kind, text]) => (kind === "t" ? { kind: "assistant", md: text, lines: [] } : { kind: "tool", lines: [{ indent: 0, text }] })) });

  /** Draws the turns from `base` on and returns them all; `changed` on it says whether anything drawn is different now. */
  function render(el, text, agentId, { open = new Set(), src = null, hist = null, brief = false, live = false } = {}) {
    const ts = compose(text, agentId, { src, hist, live });
    let node = el.firstElementChild; ts.changed = false;
    const drop = () => { const gone = node; node = node.nextElementSibling; gone.remove(); ts.changed = true; };
    for (let i = ts.base; i < ts.length; i++) {
      const html = turnHtml(ts[i], i, { brief, live: live && i === ts.length - 1 });
      while (node && !(Number(node.dataset.turn) >= i)) drop();
      const old = node && Number(node.dataset.turn) === i ? node : null;
      if (old) node = node.nextElementSibling;
      if (old?.__html === html) continue;
      ts.changed = true;
      const div = document.createElement("div");
      div.className = "turn";
      div.dataset.turn = String(i);
      div.innerHTML = html;
      div.__html = html;
      for (const d of div.querySelectorAll("details[data-key]")) if (open.has(d.dataset.key)) d.open = true;
      if (old) { patch(old, div, 5); old.__html = html; } else el.insertBefore(div, node);
    }
    while (node) drop();
    return ts;
  }

  /** forgets every rendered message: their buttons are in the page's language, which changed */
  function reset() { mdCache.clear(); }
  global.hcChat = { parse, turns, toMarkdown, renderMarkdown, render, compose, recorded, sources, reset, dwidth };
})(typeof window !== "undefined" ? window : globalThis);
