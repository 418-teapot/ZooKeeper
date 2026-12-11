#!/usr/bin/env bash
# Build release tarball via container on Debian 10.
# Produces: build/release/zookeeper-<VERSION>-linux-gnu-x86_64.tar.gz
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT_DIR"

CONTAINER_TOOL="${CONTAINER_TOOL:-podman}"

VERSION="$(git describe --tags --abbrev=0 2>/dev/null || true)"
if [ -z "$VERSION" ]; then
  echo "✖ 错误：找不到 Git 标签，无法确定版本号。" >&2
  echo "  请先通过 git tag 创建一个版本标签（例如 v1.0.0），再运行此脚本。" >&2
  exit 1
fi

IMAGE="zookeeper-build"
TARBALL="zookeeper-${VERSION}-linux-gnu-x86_64.tar.gz"

STAGING="$(mktemp -d)"
trap 'rm -rf "$STAGING"' EXIT

echo "━━━ 步骤 1/4：构建容器 ${IMAGE} ━━━"
"$CONTAINER_TOOL" build -t "$IMAGE" -f Dockerfile.debian10 .

echo "━━━ 步骤 2/4：编译 Rust 工具 ━━━"
"$CONTAINER_TOOL" run --rm -v "$ROOT_DIR:/workspace" "$IMAGE" ./scripts/rust/build.sh

found_bins=0
for main in "$ROOT_DIR"/tools/*/src/main.rs; do
  [ -f "$main" ] || continue
  found_bins=$((found_bins + 1))
  bin="$(basename "$(dirname "$(dirname "$main")")")"
  if [ ! -f "$ROOT_DIR/build/bin/$bin" ]; then
    echo "✖ 错误：编译失败，找不到二进制文件 build/bin/$bin。" >&2
    exit 1
  fi
done
if [ "$found_bins" -eq 0 ]; then
  echo "✖ 错误：未发现任何 Rust 二进制 crate。" >&2
  exit 1
fi
if [ ! -f "$ROOT_DIR/build/zweb/zweb.node" ]; then
  echo "✖ 错误：编译失败，找不到 zweb N-API addon。" >&2
  exit 1
fi

echo "━━━ 步骤 3/4：准备打包文件 ━━━"
mkdir -p "$STAGING/zookeeper/build/bin"
cp "$ROOT_DIR/build/bin/"* "$STAGING/zookeeper/build/bin/"
mkdir -p "$STAGING/zookeeper/build/zweb"
cp "$ROOT_DIR/build/zweb/zweb.node" "$STAGING/zookeeper/build/zweb/"
cp install.py config.toml .env.example AGENTS.md README.md "$STAGING/zookeeper/"
cp -r installer src vendor skills wiki "$STAGING/zookeeper/"
find "$STAGING/zookeeper/installer" -type d -name __pycache__ \
  -prune -exec rm -rf {} +
printf '%s\n' "${VERSION#v}" > "$STAGING/zookeeper/VERSION"

echo "━━━ 步骤 4/4：打包发布包 ━━━"
mkdir -p build/release
tar czf "build/release/$TARBALL" -C "$STAGING" zookeeper

echo ""
echo "✓ 发布包已生成：build/release/$TARBALL"
echo "  大小：$(du -h "build/release/$TARBALL" | cut -f1)"
