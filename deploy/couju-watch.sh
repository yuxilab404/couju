#!/usr/bin/env bash
# 凑局线上状态的几项检查，出事时调 couju-notify 发微信。
# miao-deploy.sh 每次部署时把它装到 $ROOT/bin/couju-watch；couju-poll 每 2 分钟调用：
#
#   couju-watch tick                   查健康：连续 3 次失败（约 6 分钟）发"线上挂了"，恢复后发"恢复了"；再把到点的排队消息发掉
#   couju-watch pending <版本> [原因]   main 上有新版本还没部署上。同一个新版本挂了 1 小时以上才算卡住，攒到早上告诉 Owner
#   couju-watch uptodate                  线上已经是最新（或新版本已经回滚并通知过）：清掉"卡住"的记录
#
# "很久没有新版本"不算卡住：Owner 可能就是没写代码。只有 Release 上的版本比线上新、又迟迟没部署上才算。
set -uo pipefail
export TZ=Asia/Shanghai

ROOT=${COUJU_ROOT:-/var/lib/couju}
DIR=$ROOT/notify
NOTIFY=${COUJU_NOTIFY:-$ROOT/bin/couju-notify}
FAILS_TO_ALERT=${WATCH_FAILS_TO_ALERT:-3}
STUCK_AFTER=${WATCH_STUCK_AFTER:-3600}

now() { echo "${COUJU_NOW:-$(date +%s)}"; } # COUJU_NOW 只给测试用
notify() { [ -x "$NOTIFY" ] && "$NOTIFY" "$@"; return 0; }
deployed() { cat "$ROOT/deployed" 2>/dev/null; }
mkdir -p "$DIR"

tick() {
  # 从没部署过就没有"挂了"可言
  if [ -f "$ROOT/deployed" ]; then
    if curl -fsS --max-time 5 http://127.0.0.1:8790/api/health >/dev/null 2>&1; then
      if [ -f "$DIR/down-since" ]; then
        local mins=$((($(now) - $(cat "$DIR/down-since")) / 60))
        rm -f "$DIR/down-since"
        notify send urgent "up-$(now)" "凑局恢复了" "健康检查又通过了，前后挂了大约 $mins 分钟。线上版本 $(deployed)。"
      fi
      rm -f "$DIR/health-fails"
    else
      local c
      c=$(($(cat "$DIR/health-fails" 2>/dev/null || echo 0) + 1))
      echo "$c" >"$DIR/health-fails"
      if [ "$c" -ge "$FAILS_TO_ALERT" ] && [ ! -f "$DIR/down-since" ]; then
        now >"$DIR/down-since"
        local st
        st=$(docker ps -a -f 'name=^couju$' --format '{{.Status}}' 2>/dev/null | head -n 1)
        notify send urgent "down-$(now)" "凑局线上挂了" "健康检查已经连续 $c 次没通过（每 2 分钟一次）。容器状态：${st:-没有 couju 容器}。线上版本 $(deployed)。
看日志：docker logs --tail 100 couju；journalctl -u couju-deploy --since today"
      fi
    fi
  fi
  notify flush
}

pending() {
  local build=$1 reason=${2:-} t pb first
  t=$(now)
  read -r pb first 2>/dev/null <"$DIR/pending" || true
  if [ "${pb:-}" != "$build" ]; then
    # 旧的待部署版本已经被更新的版本替换，它的排队提醒过时了
    notify drop stuck-
    first=$t
    echo "$build $first" >"$DIR/pending"
    rm -f "$DIR/pending-reason"
  fi
  [ -n "$reason" ] && echo "$reason" >"$DIR/pending-reason"
  if [ $((t - first)) -ge "$STUCK_AFTER" ]; then
    local why
    why=$(cat "$DIR/pending-reason" 2>/dev/null)
    notify send digest "stuck-$build" "凑局部署卡住了" "main 上的新版本 $build 已经 $(((t - first) / 60)) 分钟没部署上，线上还是 $(deployed)。最近一次失败：${why:-还没开始部署}。
看日志：journalctl -u couju-deploy --since today"
  fi
}

uptodate() {
  rm -f "$DIR/pending" "$DIR/pending-reason"
  # 卡住的消息还在排队就撤掉，免得早上收到一条已经过时的提醒
  notify drop stuck-
}

case ${1:-} in
  tick) tick ;;
  pending) pending "${2:?版本}" "${3:-}" ;;
  uptodate) uptodate ;;
  *) echo "用法：couju-watch tick|pending|uptodate"; exit 2 ;;
esac
