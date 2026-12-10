#!/bin/sh
# Node-side regression tests. They run the app's real modules (three.js + three-vrm, no browser) against two real models.
#   npm i --no-save @napi-rs/canvas fake-indexeddb        (test-only packages)
#   MODEL_DIR=/path/to/models VRM0=a.vrm VRM1=b.vrm sh tests/node/run.sh
set -e
cd "$(dirname "$0")"
fail=0
for t in history glb loop latch blend hidden propundo; do
  echo "== $t"
  ../../node_modules/.bin/esbuild $t.mjs --bundle --platform=node --format=esm --outfile=../../node_modules/.tmp-$t.mjs --log-level=error --external:@napi-rs/canvas --external:fake-indexeddb \
    --banner:js="import {createRequire} from 'module';const require=createRequire(import.meta.url);"
  node ../../node_modules/.tmp-$t.mjs 2>&1 | grep -v "attempts to bind"
done
rm -f ../../node_modules/.tmp-*.mjs
