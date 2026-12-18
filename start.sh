#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

CFG="${1:-config/nodes.json}"

# 依赖检查：未安装 ws 时提示自动安装，可回车确认或 Ctrl-C 取消
if [ ! -d node_modules/ws ]; then
  read -rp "未检测到项目依赖，即将执行 npm install 安装。按回车继续，按 Ctrl-C 取消..." _ < /dev/tty
  npm install || { echo "依赖安装失败，请手动运行 npm install"; exit 1; }
fi

NODES=$(node --input-type=module -e '
  import { loadConfig, isLocalPeer } from "./src/config.js";
  const c = loadConfig(process.argv[1]);
  if (!c._bootstrap) {
    const ids = new Set();
    for (const n of [c.self, ...c.peers]) {
      if (!n.id || ids.has(n.id)) throw new Error("节点 id 缺失或重复");
      ids.add(n.id);
      if (n === c.self || isLocalPeer(n)) console.log(n.id, n.port);
    }
  }
' -- "$CFG")

declare -a PIDS=()
cleanup() {
  echo "清理中..."
  for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done
  wait
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -z "$NODES" ]; then
  echo "检测到精简配置，首次启动自动生成节点 id 并回写..."
  read -rp "引导节点昵称: " nick < /dev/tty
  nick=${nick:-}
  exec node src/node.js --config "$CFG" --nickname "$nick"
else
  while read -r id port; do
    read -rp "节点 ${id} 昵称: " nick < /dev/tty
    nick=${nick:-$id}
    node src/node.js --config "$CFG" --nickname "$nick" --id "$id" --port "$port" &
    PIDS+=("$!")
  done <<< "$NODES"
fi

echo "按 Ctrl-C 停止所有节点"
# macOS Bash 3.2 没有 wait -n，只等待已经退出的子进程。
while ((${#PIDS[@]})); do
  for i in "${!PIDS[@]}"; do
    p=${PIDS[$i]}
    if ! kill -0 "$p" 2>/dev/null; then
      unset 'PIDS[i]'
      wait "$p" || exit "$?"
    fi
  done
  if ((${#PIDS[@]})); then sleep 0.1; fi
done
