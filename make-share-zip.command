#!/bin/bash
# 双击运行：委托给受版本控制的 make-share.command
set -euo pipefail
BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
exec bash "$BASE_DIR/make-share.command"