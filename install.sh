#!/usr/bin/env bash
# 一键安装 / 更新 AGY监控 插件（macOS / Linux）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$SCRIPT_DIR/plugin"
TARGET_DIR="${HOME}/.gemini/config/plugins/agy-monitor"
BACKUPS_ROOT="$SCRIPT_DIR/backups"
SKIP_TESTS=0
KEEP_BACKUPS=5

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Options:
  --target <dir>   Custom plugin installation directory
                   (default: ~/.gemini/config/plugins/agy-monitor)
  --skip-tests     Skip running node --test after syncing files
  -h, --help       Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { echo "Error: --target requires a directory argument" >&2; exit 1; }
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

version_lt() {
  local cur="${1#v}" req="${2#v}"
  local c1 c2 c3 r1 r2 r3
  IFS='.' read -r c1 c2 c3 <<< "${cur%%-*}"
  IFS='.' read -r r1 r2 r3 <<< "${req%%-*}"
  c1=${c1:-0}; c2=${c2:-0}; c3=${c3:-0}
  r1=${r1:-0}; r2=${r2:-0}; r3=${r3:-0}
  if (( c1 != r1 )); then (( c1 < r1 )); return; fi
  if (( c2 != r2 )); then (( c2 < r2 )); return; fi
  (( c3 < r3 ))
}

prune_old_plugin_backups() {
  local root="$1"
  local keep="${2:-5}"
  [[ -d "$root" ]] || return 0

  local entries=()
  local dir name ts ms
  for dir in "$root"/*; do
    [[ -d "$dir" ]] || continue
    name="$(basename "$dir")"
    [[ "$name" == shortcuts-* ]] && continue
    if [[ "$name" =~ (^|-)([0-9]{8}-[0-9]{6})(-([0-9]+))?$ ]]; then
      ts="${BASH_REMATCH[2]}"
      ms="${BASH_REMATCH[4]:-000}"
      printf -v ms '%03d' "$((10#$ms))"
      entries+=("${ts}-${ms}|${dir}")
    fi
  done

  (( ${#entries[@]} > keep )) || return 0

  local sorted_line idx=0 path
  while IFS= read -r sorted_line; do
    idx=$((idx + 1))
    if (( idx > keep )); then
      path="${sorted_line#*|}"
      rm -rf "$path"
    fi
  done < <(printf '%s\n' "${entries[@]}" | LC_ALL=C sort -r)
}

TOTAL_STEPS=3
if (( SKIP_TESTS )); then TOTAL_STEPS=2; fi

echo "=== AGY监控 一键安装与更新 (macOS / Linux) ==="

# 1. 检测 Node.js（Antigravity sidecar 运行依赖）
if ! command -v node >/dev/null 2>&1; then
  echo "Error: 未检测到 Node.js，请先安装 Node.js 22.13+ LTS (https://nodejs.org/) 并确保 node 在 PATH 中。" >&2
  exit 1
fi
NODE_VER="$(node --version | tr -d '[:space:]')"
echo "[1/${TOTAL_STEPS}] Node.js 就绪: ${NODE_VER}"
if version_lt "$NODE_VER" "22.13.0"; then
  echo "Warning: 检测到当前 Node.js 版本为 ${NODE_VER}；AGY监控 依赖内置 node:sqlite，建议升级至 Node.js 22.13+ LTS。" >&2
fi

# 2. 备份并安装插件到目标目录
if [[ ! -d "$SRC_DIR" ]]; then
  echo "Error: 未找到插件源码目录: ${SRC_DIR}" >&2
  exit 1
fi

if [[ -d "$TARGET_DIR" ]]; then
  STAMP="$(date '+%Y%m%d-%H%M%S')"
  BACKUP_DIR="${BACKUPS_ROOT}/${STAMP}"
  mkdir -p "$BACKUP_DIR"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude='node_modules' --exclude='__pycache__' --exclude='backups' --exclude='.update-in-progress' \
      "${TARGET_DIR}/" "${BACKUP_DIR}/"
  else
    cp -R "${TARGET_DIR}/." "${BACKUP_DIR}/"
    rm -rf "${BACKUP_DIR}/node_modules" "${BACKUP_DIR}/__pycache__" "${BACKUP_DIR}/backups" "${BACKUP_DIR}/.update-in-progress"
  fi
  echo "[2/${TOTAL_STEPS}] 已备份原有插件至: ${BACKUP_DIR}"
  prune_old_plugin_backups "$BACKUPS_ROOT" "$KEEP_BACKUPS"
fi

mkdir -p "$TARGET_DIR"
UPDATE_LOCK="${TARGET_DIR}/.update-in-progress"
cleanup_lock() {
  rm -f "$UPDATE_LOCK"
}
trap cleanup_lock EXIT
printf '%s\n' "$$" > "$UPDATE_LOCK"

if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --exclude='node_modules' \
    --exclude='__pycache__' \
    --exclude='backups' \
    --exclude='.update-in-progress' \
    "${SRC_DIR}/" "${TARGET_DIR}/"
else
  # Remove stale files except lockfile, then copy fresh plugin tree
  find "$TARGET_DIR" -mindepth 1 -maxdepth 1 ! -name '.update-in-progress' -exec rm -rf {} +
  cp -R "${SRC_DIR}/." "${TARGET_DIR}/"
fi
cleanup_lock
trap - EXIT

echo "[2/${TOTAL_STEPS}] 插件已安装/更新至: ${TARGET_DIR}"

# 3. 运行单元测试验证插件健康状态
if (( ! SKIP_TESTS )); then
  TEST_FILE="${TARGET_DIR}/test/telemetry.test.mjs"
  if [[ -f "$TEST_FILE" ]]; then
    echo "[3/${TOTAL_STEPS}] 正在运行单元测试..."
    node --test "$TEST_FILE"
  fi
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
