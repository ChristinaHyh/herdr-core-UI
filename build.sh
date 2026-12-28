#!/bin/sh
# Builds ./samaritan: the page first (build.ts, needs bun), then the server with the page inside it (cargo).
# --page: the page alone. Rust: https://rustup.rs (a user-level install is enough).
set -eu
cd "$(dirname "$0")"
[ -d node_modules/rolldown ] || bun install --frozen-lockfile
bun build.ts
[ "${1:-}" = "--page" ] && exit 0
PATH="$HOME/.cargo/bin:$PATH" cargo build --release --locked
# a new file in its place: the running one is not disturbed
cp "${CARGO_TARGET_DIR:-target}/release/samaritan" samaritan.new && mv samaritan.new samaritan
ls -l samaritan
