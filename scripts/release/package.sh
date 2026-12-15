#!/usr/bin/env bash
# Build release tarball via container on Debian 10.
# Produces: build/release/zookeeper-<VERSION>-linux-gnu-<ARCH>.tar.gz
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT_DIR"

CONTAINER_TOOL="${CONTAINER_TOOL:-podman}"

VERSION="$(git describe --tags --abbrev=0)"

IMAGE="zookeeper-build"
TARBALL="zookeeper-${VERSION}-linux-gnu-$(uname -m).tar.gz"

STAGING="$(mktemp -d)"
trap 'rm -rf "$STAGING"' EXIT

echo "━━━ 步骤 1/4：构建容器 ${IMAGE} ━━━"
"$CONTAINER_TOOL" build -t "$IMAGE" -f scripts/release/Dockerfile.debian10 scripts/release

echo "━━━ 步骤 2/4：编译 Rust 工具 ━━━"
git archive HEAD .cargo scripts/rust tools \
  | "$CONTAINER_TOOL" run --rm -i "$IMAGE" \
      bash -ec 'tar -xf - && ./scripts/rust/build.sh >&2 && tar -C build -cf - bin zweb' \
  > "$STAGING/build.tar"

echo "━━━ 步骤 3/4：准备打包文件 ━━━"
mkdir -p "$STAGING/zookeeper/build"
tar -C "$STAGING/zookeeper/build" -xf "$STAGING/build.tar"
cp install.py config.toml .env.example package.json README.md \
  "$STAGING/zookeeper/"
cp -r installer src skills wiki "$STAGING/zookeeper/"
rm -rf "$STAGING/zookeeper/installer/tests"
find "$STAGING/zookeeper/installer" -type d -name __pycache__ \
  -prune -exec rm -rf {} +
printf '%s\n' "${VERSION#v}" > "$STAGING/zookeeper/VERSION"

echo "━━━ 步骤 4/4：打包发布包 ━━━"
mkdir -p build/release
tar czf "build/release/$TARBALL" -C "$STAGING" zookeeper

echo ""
echo "✓ 发布包已生成：build/release/$TARBALL"
echo "  大小：$(du -h "build/release/$TARBALL" | cut -f1)"
