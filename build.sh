#!/usr/bin/env bash
set -euo pipefail

# ========== 可配置变量 ==========
REPO="7134g/lukac"          # GitHub 仓库，格式 owner/repo
VERSION="v1.0.1"                         # 本次发布的版本号 / tag
BUILD_DIR="dist"                         # npm run build 的产物目录
ZIP_NAME="lukac-${VERSION}.zip"        # 压缩包文件名
RELEASE_TITLE="Release ${VERSION}"       # Release 标题
RELEASE_NOTES="本次发布包含构建产物 ${ZIP_NAME}"  # Release 说明
PACKAGE_DIR_NAME="lukac"                 # 解压后顶层目录名
# ================================

echo "==> 前置检查：gh 可用性与权限"

if ! command -v gh >/dev/null 2>&1; then
  echo "❌ 未找到 gh 命令，请先安装 GitHub CLI : winget install --id GitHub.cli --source winget"
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "❌ gh 未登录，请先执行：gh auth login"
  exit 1
fi

if ! gh repo view "$REPO" >/dev/null 2>&1; then
  echo "❌ 无法访问仓库 $REPO，请检查仓库名、网络或 token 权限"
  exit 1
fi

PUSH_PERM="$(gh api "repos/${REPO}" --jq '.permissions.push' 2>/dev/null || echo "")"
if [ "$PUSH_PERM" = "false" ]; then
  echo "❌ 当前账号对 $REPO 没有写权限，无法创建 Release"
  exit 1
fi

echo "==> 0/4 检查远程 tag 是否已存在"
REMOTE_TAG="$(git ls-remote --tags --refs origin "refs/tags/${VERSION}")"
if [ -n "$REMOTE_TAG" ]; then
  echo "远程 tag ${VERSION} 已存在，停止发布：不创建 tag，也不推送"
  exit 0
fi

echo "==> 1/4 构建项目"
npm run build

echo "==> 2/4 打包为 zip（解压后目录名为 ${PACKAGE_DIR_NAME}）"
if [ ! -d "$BUILD_DIR" ]; then
  echo "构建目录 $BUILD_DIR 不存在，请检查 npm run build 的输出路径"
  exit 1
fi

rm -f "$ZIP_NAME"

# 暂存目录：把 dist 的内容放进 lukac/ 下，再压缩 lukac/
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

mkdir -p "$STAGE_DIR/${PACKAGE_DIR_NAME}"
cp -r "$BUILD_DIR"/. "$STAGE_DIR/${PACKAGE_DIR_NAME}/"

ZIP_ABS="$(pwd)/${ZIP_NAME}"

if command -v zip >/dev/null 2>&1; then
  (cd "$STAGE_DIR" && zip -r "$ZIP_ABS" "${PACKAGE_DIR_NAME}")
elif command -v tar.exe >/dev/null 2>&1; then
  (cd "$STAGE_DIR" && tar.exe -a -c -f "$ZIP_ABS" "${PACKAGE_DIR_NAME}")
elif command -v 7z >/dev/null 2>&1; then
  (cd "$STAGE_DIR" && 7z a "$ZIP_ABS" "${PACKAGE_DIR_NAME}" >/dev/null)
elif command -v powershell.exe >/dev/null 2>&1; then
  WIN_STAGE_PKG="$(cygpath -w "${STAGE_DIR}/${PACKAGE_DIR_NAME}")"
  WIN_ZIP_NAME="$(cygpath -w "${ZIP_ABS}")"
  powershell.exe -NoProfile -Command \
    "Compress-Archive -Path '${WIN_STAGE_PKG}' -DestinationPath '${WIN_ZIP_NAME}' -Force"
else
  echo "未找到可用的打包工具（zip / tar.exe / 7z / powershell.exe）"
  exit 1
fi

echo "==> 3/4 创建并推送 git tag"
if git rev-parse -q --verify "refs/tags/${VERSION}" >/dev/null; then
  echo "本地 tag ${VERSION} 已存在，远程不存在，直接推送"
else
  git tag -a "${VERSION}" -m "Release ${VERSION}"
fi
git push origin "${VERSION}"

echo "==> 4/4 创建 GitHub Release 并上传附件"
gh release create "$VERSION" "$ZIP_NAME" \
  --repo "$REPO" \
  --title "$RELEASE_TITLE" \
  --notes "$RELEASE_NOTES"

echo "✅ 发布完成：https://github.com/${REPO}/releases/tag/${VERSION}"