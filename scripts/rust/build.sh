#!/usr/bin/env bash
# Build Rust CLI binaries and zweb N-API addon in release mode.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
MANIFEST="$ROOT_DIR/tools/Cargo.toml"
TARGET_DIR="$ROOT_DIR/build/cargo/release"
BIN_DIR="$ROOT_DIR/build/bin"
NODE_PATH="$ROOT_DIR/build/zweb/zweb.node"

"${RUST_CARGO:-cargo}" build --manifest-path "$MANIFEST" --release

rm -rf "$BIN_DIR"
mkdir -p "$BIN_DIR"

found_bins=0
for main in "$ROOT_DIR"/tools/*/src/main.rs; do
  [ -f "$main" ] || continue
  found_bins=$((found_bins + 1))
  bin="$(basename "$(dirname "$(dirname "$main")")")"
  src="$TARGET_DIR/$bin"
  if [ ! -f "$src" ]; then
    echo "error: expected binary not found: $src" >&2
    exit 1
  fi
  cp "$src" "$BIN_DIR/$bin"
done

if [ "$found_bins" -eq 0 ]; then
  echo "error: no binary crates found under $ROOT_DIR/tools" >&2
  exit 1
fi

mkdir -p "$(dirname "$NODE_PATH")"
rm -f "$NODE_PATH"
shopt -s nullglob
for candidate in "$TARGET_DIR"/*zweb.so "$TARGET_DIR"/*zweb.dylib "$TARGET_DIR"/*zweb.dll; do
  cp "$candidate" "$NODE_PATH"
  break
done
shopt -u nullglob

if [ ! -f "$NODE_PATH" ]; then
  echo "error: expected zweb addon not found in $TARGET_DIR" >&2
  exit 1
fi
