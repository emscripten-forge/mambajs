#!/bin/bash
# Build the Emscripten FS test fixture (fsmod.js and fsmod.wasm), requires emcc in the PATH
set -euo pipefail

FIXTURE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo 'int main(void) { return 0; }' > "$TMP_DIR/empty.c"

emcc "$TMP_DIR/empty.c" -o "$FIXTURE_DIR/fsmod.js" \
  -sMODULARIZE=1 -sENVIRONMENT=node -sFORCE_FILESYSTEM=1 -sALLOW_MEMORY_GROWTH=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,addRunDependency,removeRunDependency

echo "Built $FIXTURE_DIR/fsmod.js and fsmod.wasm with $(emcc --version | head -1)"
