#!/bin/sh
# Fetch the Faro bundles for the e2e suite.
#
# Into `e2e/.faro/` and not into `target/site/pkg/`, which was the first
# attempt: `cargo leptos serve` rebuilds that directory and deletes anything
# it did not put there, so the files vanished between vendoring and the test
# run and `faro-init.js` quietly returned without recording. The spec serves
# these two files itself with `page.route`, which no build step can undo.
#
# Version pinned to the same ARG as the Dockerfile. If one moves, move both.
set -eu
V=2.16.0
cd "$(dirname "$0")/.."
DEST=e2e/.faro
mkdir -p "$DEST"
curl -sfL -o "$DEST/faro-web-sdk.js" "https://unpkg.com/@grafana/faro-web-sdk@$V/dist/bundle/faro-web-sdk.iife.js"
curl -sfL -o "$DEST/faro-replay.js"  "https://unpkg.com/@grafana/faro-instrumentation-replay@$V/dist/bundle/faro-instrumentation-replay.iife.js"
test -s "$DEST/faro-web-sdk.js"
test -s "$DEST/faro-replay.js"
echo "vendored Faro $V into $DEST"
