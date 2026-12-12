#!/usr/bin/env bash
# 一键安装 / 更新 AGY监控 插件（macOS / Linux）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/agy-monitor"
SKIP_TESTS=0

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Options:
  --target <dir>   Custom plugin installation directory
                   (default: ~/.gemini/config/plugins/agy-monitor)
  --skip-tests     Skip running node --test in staging before activation
  -h, --help       Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { echo "Error: --target requires a directory argument" >&2; exit 1; }
      [[ -n "$2" && "$2" != --* ]] || { echo "Error: invalid target directory" >&2; exit 1; }
      TARGET_DIR="$2"
      shift 2
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22.13+ is required." >&2
  exit 1
fi

if (( SKIP_TESTS )); then
  node "$SCRIPT_DIR/scripts/install-plugin.mjs" "$TARGET_DIR" --skip-tests
else
  node "$SCRIPT_DIR/scripts/install-plugin.mjs" "$TARGET_DIR"
fi

echo ""
echo "安装完成！请完全退出并重新启动 Antigravity，即可使用右侧 AGY监控 面板。"
case "$(uname -s)" in
  Darwin)
    echo "如需底部监控栏和每轮用量胶囊，请在启动 Antigravity 时附加调试端口参数："
    echo '  open -na "Antigravity" --args --remote-debugging-port=0'
    ;;
  Linux)
    echo "如需底部监控栏和每轮用量胶囊，请在启动命令或 .desktop 入口的 Exec 中加入："
    echo '  --remote-debugging-port=0'
    ;;
  *)
    echo "如需底部监控栏和每轮用量胶囊，请在启动 Antigravity 时传入 --remote-debugging-port=0。"
    ;;
esac
