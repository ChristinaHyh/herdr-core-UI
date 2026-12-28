#!/usr/bin/env bun
/**
 * web/ + vendor/ -> dist/, which build.rs puts into the program. The page is one file (its styles and scripts in
 * it, so opening it takes one request); the libraries stay apart, named by their content, and are fetched
 * once the page shows. Everything is minified and packed (brotli, gzip) here, once.
 * The minifier is oxc, from rolldown (package.json).
 */
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { minify } from "rolldown/utils";
const root = import.meta.dir;
const css = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s*\n\s*/g, "\n").replace(/\n+/g, "").replace(/;}/g, "}").replace(/\{\s+/g, "{").trim();
const text = (path: string) => readFileSync(join(root, path), "utf8");
const hash = (data: string | Buffer) => Bun.hash(data).toString(36).slice(0, 9);
async function js(name: string, source: string) {
  // classic scripts that see each other: names at the top stay as they are
  const out = await minify(name, source, { module: false, compress: true, mangle: { toplevel: false }, codegen: { removeWhitespace: true } });
  if (out.errors?.length || !out.code) throw new Error(`${name}: ${JSON.stringify(out.errors)}`);
  return out.code as string;
}

rmSync(join(root, "dist"), { recursive: true, force: true });
const files = new Map<string, string | Buffer>();
/** adds a file under a name that carries its content's hash, and gives its address */
function add(name: string, data: string | Buffer) {
  const at = `a/${name.replace(/(\.\w+)$/, `.${hash(data)}$1`)}`; files.set(at, data); return `/${at}`;
}

const urls: Record<string, string> = {};
for (const name of readdirSync(join(root, "vendor/fonts"))) urls[`/vendor/fonts/${name}`] = add(name, readFileSync(join(root, "vendor/fonts", name)));
const logo = add("logo.svg", text("web/logo.svg"));
const katexCss = text("vendor/katex/katex.min.css")
  .replace(/,url\(fonts\/[^)]*\.(?:woff|ttf)\) format\("[^"]*"\)/g, "")
  .replace(/url\(fonts\/([^)]*\.woff2)\)/g, (_, name) => `url(${add(name, readFileSync(join(root, "vendor/katex/fonts", name)))})`);
const assets = {
  marked: add("marked.js", text("vendor/marked.min.js")), highlight: add("highlight.js", text("vendor/highlight.min.js")),
  katex: add("katex.js", text("vendor/katex/katex.min.js")), katexCss: add("katex.css", katexCss),
  xterm: add("xterm.js", await js("xterm.js", ["xterm", "addon-fit", "addon-unicode-graphemes"].map((n) => text(`vendor/xterm/${n}.js`).replace(/\/\/# sourceMappingURL.*/g, "")).join("\n;\n"))),
  xtermCss: add("xterm.css", css(text("vendor/xterm/xterm.css"))),
};
const inline = (code: string) => code.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
const code = await js("page.js", ["i18n", "marks", "chat", "app"].map((n) => text(`web/${n}.js`)).join("\n;\n"));
let style = css(text("web/app.css")); for (const [from, to] of Object.entries(urls)) style = style.replaceAll(from, to);
let page = text("web/index.html").replaceAll("/logo.svg", logo)
  .replace("/*ASSETS*/", () => `window.ASSETS = ${JSON.stringify(assets)};`)
  .replace("<!--STYLE-->", () => `<style>${style}</style>`).replace("<!--SCRIPT-->", () => `<script>${inline(code)}</script>`)
  .replace(/>\s*\n\s*</g, "><");
if (page.includes("/vendor/")) throw new Error("an address in the page was not replaced");
// not minified: the placeholders must each stay where they are
const worker = text("web/sw.js");
const build = hash(page + worker + [...files.keys()].join());
files.set("index.html", page.replaceAll("__BUILD__", build));
files.set("sw.js", worker.replaceAll("__BUILD__", build).replace('"__FILES__"', JSON.stringify([...files.keys()].filter((f) => f.startsWith("a/")).map((f) => `/${f}`))).replace("__LOGO__", logo));

for (const [name, data] of files) {
  const path = join(root, "dist", name), raw = Buffer.from(data); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, raw);
  if (name.endsWith(".woff2")) continue;
  const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 22, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
  writeFileSync(`${path}.br`, br); writeFileSync(`${path}.gz`, gzipSync(raw, { level: 9 }));
  if (raw.length > 3000) console.log(`${name}  ${raw.length} -> ${br.length}`);
}
writeFileSync(join(root, "dist/build.id"), build);
console.log(`build ${build}`);
