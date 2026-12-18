#!/bin/bash
# 双击运行：生成分享包写入 share/，维护 share/version.json（build 自增），脚本自身副本与 docs 随包分发
# macOS 双击 .command 会在终端中打开并执行。若提示无执行权限，先执行：chmod +x make-share.command

set -euo pipefail

BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$BASE_DIR"

VJSON="$BASE_DIR/share/version.json"
OLD_BUILD=0
if [ -f "$VJSON" ]; then
  OLD_BUILD=$(grep -o '"build"[[:space:]]*:[[:space:]]*[0-9]*' "$VJSON" | grep -o '[0-9]*$' | head -1 || echo "0")
fi
[ -n "$OLD_BUILD" ] || OLD_BUILD=0
NEW_BUILD=$((OLD_BUILD + 1))
STAMP=$(date +%Y%m%d-%H%M%S)
ZIP_NAME="lan-p2p-chat-share-v${NEW_BUILD}-${STAMP}.zip"
OUT="$BASE_DIR/share/$ZIP_NAME"
mkdir -p "$BASE_DIR/share"

# 打包到临时目录，用精简引导配置替换本机暴露了内网地址的 nodes.json
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 1) 复制需要分享的文件（排除本机/历史/依赖/文档）
mkdir -p "$TMP/public" "$TMP/src"
cp public/*.html public/*.js public/*.css "$TMP/public/"
cp -R public/vendor "$TMP/public/" # 截图功能依赖的前端库（html-to-image），须随包分发
find src -maxdepth 1 -name '*.js' ! -name '*.test.js' -exec cp {} "$TMP/src/" \;
cp package.json package-lock.json "$TMP/"
cp start.sh "$TMP/"
cp make-share.command "$TMP/"
cp README.md "$TMP/"
mkdir -p "$TMP/config"
cp config/nodes.example.json "$TMP/config/nodes.example.json"
cp config/nodes.min.json "$TMP/config/nodes.min.json"
cp -R docs "$TMP/docs/"
mkdir -p "$TMP/share/scripts"
cp "$0" "$TMP/share/scripts/$(basename "$0")"

# 2) 不分发本机配置或共享密钥
cp "$TMP/config/nodes.min.json" "$TMP/config/nodes.json"

# 接收方只有版本基线，不持有可供下载的 zip。
PUBLISHED=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
write_version() {
  cat <<EOF
{
  "build": $NEW_BUILD,
  "publishedAt": "$PUBLISHED",
  "releaseNotes": "",
  "zip": "$1"
}
EOF
}
write_version "" > "$TMP/share/version.json"

# 3) 打包（移动 node_modules 不在包内，接收方需 npm install）
(
  cd "$TMP"
  zip -qr "$OUT" . -x '*.DS_Store'
)

# 4) zip 成功后写回 version.json，并附带脚本自身副本
mkdir -p "$BASE_DIR/share/scripts"
cp "$0" "$BASE_DIR/share/scripts/$(basename "$0")"
write_version "$ZIP_NAME" > "$VJSON"

echo ""
echo "✔ 已生成分享包："
echo "  $OUT"
echo "  build: $NEW_BUILD"
echo ""
echo "内容："
unzip -l "$OUT" | grep -E 'docs/|share/scripts' | sed -n '1,40p' || true
echo ""
echo "请先通过环境变量 WIRE_SECRET 设置全网一致的随机口令，否则新配置没有节点间链路加密。"
echo "接收方双击 start.sh 后会自动生成节点 id、自动检测空闲端口、自动发现并连接局域网在线同事；"
echo "但需先 npm install，再 ./start.sh 启动。"
echo ""
read -rp "按回车键关闭..." _
