#!/usr/bin/env bash
# run.sh —— cron 备选入口（已按 ego-browser skill 指南 v2.2.1 校准）
# 用法：
#   ./run.sh             # 正常抓取一轮
#   ./run.sh --login     # 手动扫码登录（两阶段：先 handOff，完成后重跑确认）
#   ./run.sh --probe     # 冒烟校准
# cron 示例（30 分钟一轮）：
#   */30 * * * * cd /path/to/xianyu-stakeout && ./run.sh >> logs/cron.log 2>&1
set -u
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
mkdir -p logs data

# ---- 解析 ego-browser：PATH > 安装目录自动发现（取最新版本目录）----
EGO=""
if command -v ego-browser >/dev/null 2>&1; then
  EGO="$(command -v ego-browser)"
elif [ -n "${EGO_BROWSER_PATH:-}" ] && [ -x "${EGO_BROWSER_PATH}" ]; then
  EGO="$EGO_BROWSER_PATH"
else
  EGO="$(ls -1v "/c/Program Files/Citro Labs/ego lite/Application/"*/ego-browser.exe 2>/dev/null | tail -1)"
fi
if [ -z "$EGO" ]; then
  echo "[run.sh] 未找到 ego-browser.exe。已查找：PATH、EGO_BROWSER_PATH、Citro Labs 安装目录"
  exit 1
fi

SCRIPT="monitor.js"
case "${1:-}" in
  --probe) SCRIPT="probe-runtime.js" ;;
  --login) SCRIPT="login.js" ;;
esac

# 按 skill 指南：-e import 形式（Git Bash 也支持 heredoc，但统一用 -e 保持两入口一致）
# 文件路径转正斜杠进 file:// URL；若项目路径含空格需自行改放项目目录
ENTRY="$ROOT/$SCRIPT"
"${EGO}" nodejs -e "await import('file:///${ENTRY//\\//}')"
code=$?
if [ "$code" -eq 2 ]; then echo "[run.sh] 退出码 2：等待登录/验证，请在 ego lite「xianyu-stakeout」空间操作后重跑 ./run.sh --login"; fi
if [ "$code" -eq 1 ]; then echo "[run.sh] 退出码 1：运行错误，详见 logs/ 最新日志"; fi
exit $code
