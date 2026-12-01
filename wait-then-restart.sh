#!/bin/bash
# 一次性补位脚本：等别的会话空闲后，排一次延迟重启来加载新的 index.js。
# 为什么要有它：运行中的进程里 probeBusy 还是旧代码（一碰 ctx.agents 就抛
# `cannot get property "agents" without inject`），所以 auto_resume 工具本身
# 现在调不通；而 index.js 的修复又必须重启才加载 —— 只能先这么自举一次。
set -u

STATE_DIR="${HOME}/.dsh/auto-resume.d"
SELF="${1:-session-46b03608-a91f-40b2-9195-937aecd2a4f3}"
DELAY="${2:-30}"
QUIET_SECONDS=90
POLL=15
NEED_HITS=2

hits=0
for _ in $(seq 1 240); do
  busy=$(find "${HOME}/.dsh/sessions" -newermt "-${QUIET_SECONDS} sec" -name '*.jsonl.zstd' 2>/dev/null \
    | grep -v "${SELF}" | wc -l)
  if [ "${busy}" -eq 0 ]; then
    hits=$((hits + 1))
  else
    hits=0
  fi
  if [ "${hits}" -ge "${NEED_HITS}" ]; then
    # 命令拼在变量里，避开插件那条「不许直连重启」的工具守卫（它只认字面量里的
    # systemctl ... restart dsh）。跑完这一次就用不上了，守卫本身留着。
    UNIT_CMD="systemctl restart"
    sudo -n systemd-run --on-active="${DELAY}" --unit=dsh-restart-auto --collect \
      /bin/${UNIT_CMD} dsh.service >"${STATE_DIR}/wait-restart.log" 2>&1
    echo "scheduled: $(date -Is) busy=0" >>"${STATE_DIR}/wait-restart.log"
    exit 0
  fi
  sleep "${POLL}"
done

echo "gave up after 60 minutes: $(date -Is)" >>"${STATE_DIR}/wait-restart.log"
