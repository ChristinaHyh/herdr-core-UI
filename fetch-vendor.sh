#!/bin/sh
# Downloads the browser libraries of the page into ./vendor, which is part of the repository: needed only to
# restore or update them. Pinned versions. They are packed into the program, so the page never contacts a CDN.
set -eu
cd "$(dirname "$0")"
rm -rf vendor.tmp && mkdir -p vendor.tmp/katex vendor.tmp/fonts
fetch() { curl -fsSL --retry 3 "$1" -o "$2"; }

fetch https://registry.npmjs.org/katex/-/katex-0.16.22.tgz katex.tgz
tar xzf katex.tgz -C vendor.tmp/katex --strip-components=2 package/dist/katex.min.js package/dist/katex.min.css
tar xzf katex.tgz -C vendor.tmp/fonts --strip-components=3 --wildcards 'package/dist/fonts/*.woff2'
fetch https://registry.npmjs.org/marked/-/marked-15.0.12.tgz marked.tgz
tar xzf marked.tgz -C vendor.tmp --strip-components=1 package/marked.min.js
fetch https://registry.npmjs.org/@highlightjs/cdn-assets/-/cdn-assets-11.11.1.tgz hljs.tgz
tar xzf hljs.tgz -C vendor.tmp --strip-components=1 package/highlight.min.js package/styles/github-dark-dimmed.min.css

mv vendor.tmp/fonts vendor.tmp/katex/fonts
# the UI fonts: small subsets kept in ./fonts (see its README)
mkdir -p vendor.tmp/fonts && cp fonts/*.woff2 vendor.tmp/fonts/
# the terminal: xterm.js and its addons
mkdir -p vendor.tmp/xterm
fetch https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz xterm.tgz
tar xzf xterm.tgz -C vendor.tmp/xterm --strip-components=2 package/lib/xterm.js package/css/xterm.css
fetch https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz fit.tgz
tar xzf fit.tgz -C vendor.tmp/xterm --strip-components=2 package/lib/addon-fit.js
fetch https://registry.npmjs.org/@xterm/addon-unicode-graphemes/-/addon-unicode-graphemes-0.4.0.tgz graphemes.tgz
tar xzf graphemes.tgz -C vendor.tmp/xterm --strip-components=2 package/lib/addon-unicode-graphemes.js
# one change, from Ovis: a long IME composition keeps its end in view, not its start
awk '/composition-view\.active/ { on = 1 }
  on && /display: block;/ { print "    /* flex-end: a composition clipped to its max-width overflows at its start, keeping its end in view */"; print "    display: flex;"; print "    justify-content: flex-end;"; on = 0; next }
  { print }' vendor.tmp/xterm/xterm.css > vendor.tmp/xterm.css && mv vendor.tmp/xterm.css vendor.tmp/xterm/xterm.css
rm -rf vendor && mv vendor.tmp vendor
rm -f katex.tgz marked.tgz hljs.tgz xterm.tgz fit.tgz graphemes.tgz
echo "vendor/: katex 0.16.22, marked 15.0.12, highlight.js 11.11.1, xterm.js 6.0.0 ($(du -sh vendor | cut -f1))"
