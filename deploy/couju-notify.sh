#!/usr/bin/env bash
# 凑局出事时给 Owner 发微信（默认走 Server酱）。
# miao-deploy.sh 每次部署时把它装到 $ROOT/bin/couju-notify，couju-poll、couju-watch、miao-deploy.sh 调用。
#
#   couju-notify send <urgent|day|digest> <去重键> <标题> [正文]
#       urgent：马上发，半夜也发（线上挂了）
#       day   ：白天马上发，夜里攒到早上（自动回滚了）
#       digest：攒到下一个早上一起发（部署卡住这类不急的）
#       同一个去重键在冷却期内（默认 12 小时）只发一次。
#   couju-notify flush           把到点的排队消息合成一条发出去（couju-watch 每轮调用）
#   couju-notify drop <键前缀>    撤掉还没发出去的排队消息（问题已经自己好了）
#   couju-notify test            立即发一条测试消息，看配置对不对
#
# 配置在 $ROOT/notify.env（权限 600，不入库，不进容器）：
#   NOTIFY_KEY=Server酱的 SendKey
#   NOTIFY_KIND=serverchan          可选，默认 serverchan；企业微信群机器人填 wecom，KEY 填 webhook 的 key
# 没有这个文件就什么都不发、不排队，直接退出 0。
# Server酱免费额度每天只有几条，所以只在状态变化时发、按键去重、到点的消息合成一条。
set -uo pipefail
export TZ=Asia/Shanghai

ROOT=${COUJU_ROOT:-/var/lib/couju}
DIR=$ROOT/notify
CONF=$ROOT/notify.env
DAY_START=${NOTIFY_DAY_START:-9}   # 白天从 9 点
DAY_END=${NOTIFY_DAY_END:-22}      # 到 22 点
COOLDOWN=${NOTIFY_COOLDOWN:-43200}

log() { echo "[couju-notify] $*"; }
now() { echo "${COUJU_NOW:-$(date +%s)}"; } # COUJU_NOW 只给测试用

conf() { [ -f "$CONF" ] && sed -n "s/^$1=//p" "$CONF" | tail -n 1 | tr -d "\"' \r\t"; }
KEY=$(conf NOTIFY_KEY)
KIND=$(conf NOTIFY_KIND)
KIND=${KIND:-serverchan}

hour() { echo $((10#$(date -d "@$1" +%H))); }
is_day() { local h; h=$(hour "$1"); [ "$h" -ge "$DAY_START" ] && [ "$h" -lt "$DAY_END" ]; }
# 下一个早上 DAY_START 点（已经过了今天的就是明天的）
next_morning() {
  local t
  t=$(date -d "$(date -d "@$1" +%F) $DAY_START:00" +%s)
  [ "$1" -ge "$t" ] && t=$((t + 86400))
  echo "$t"
}

json_str() {
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\n'/\\n}; s=${s//$'\r'/}; s=${s//$'\t'/ }
  printf '"%s"' "$s"
}

# 真正发出去。成功返回 0。不打印返回内容和 URL：里面有 key。
push() {
  local title=$1 body=$2 url resp
  case $KIND in
    serverchan)
      case $KEY in
        sctp*) url="https://$(echo "$KEY" | sed -n 's/^sctp\([0-9]*\)t.*/\1/p').push.ft07.com/send/$KEY.send" ;;
        *) url="https://sctapi.ftqq.com/$KEY.send" ;;
      esac
      resp=$(curl -sS --max-time 20 --data-urlencode "title=$title" --data-urlencode "desp=$body" "$url" 2>/dev/null) || return 1
      echo "$resp" | grep -Eq '"code"[[:space:]]*:[[:space:]]*0([^0-9]|$)'
      ;;
    wecom)
      resp=$(curl -sS --max-time 20 -H 'Content-Type: application/json' \
        -d "{\"msgtype\":\"text\",\"text\":{\"content\":$(json_str "$title"$'\n\n'"$body")}}" \
        "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=$KEY" 2>/dev/null) || return 1
      echo "$resp" | grep -Eq '"errcode"[[:space:]]*:[[:space:]]*0([^0-9]|$)'
      ;;
    *) log "不认识的 NOTIFY_KIND=$KIND"; return 1 ;;
  esac
}

flush() {
  [ -n "$KEY" ] || return 0
  local t n f title body
  t=$(now)
  local due=()
  for f in "$DIR"/queue/*; do
    [ -f "$f" ] || continue
    [ "$(basename "$f" | cut -d- -f1)" -le "$t" ] && due+=("$f")
  done
  n=${#due[@]}
  [ "$n" -gt 0 ] || return 0
  if [ "$n" -eq 1 ]; then
    title=$(head -n 1 "${due[0]}")
    body=$(tail -n +2 "${due[0]}")
  else
    title="凑局：有 $n 件事"
    body=""
    for f in "${due[@]}"; do
      body+="### $(head -n 1 "$f")"$'\n\n'"$(tail -n +2 "$f")"$'\n\n'
    done
  fi
  if push "$title" "$body"; then
    rm -f "${due[@]}"
    log "已推送：$title"
  else
    log "推送失败，下一轮再试：$title"
    return 1
  fi
}

send() {
  local level=$1 key title=$3 body=${4:-} t due
  key=$(echo "$2" | tr -c 'A-Za-z0-9_.\n-' '_')
  log "$level $key：$title"
  [ -n "$KEY" ] || return 0 # 没配置推送：只留日志
  t=$(now)
  mkdir -p "$DIR/sent" "$DIR/queue"
  if [ -f "$DIR/sent/$key" ] && [ $((t - $(cat "$DIR/sent/$key"))) -lt "$COOLDOWN" ]; then
    return 0
  fi
  case $level in
    urgent) due=$t ;;
    day) if is_day "$t"; then due=$t; else due=$(next_morning "$t"); fi ;;
    digest) due=$(next_morning "$t") ;;
    *) log "不认识的级别 $level"; return 1 ;;
  esac
  echo "$t" >"$DIR/sent/$key"
  printf '%s\n%s\n' "$title" "$body" >"$DIR/queue/$due-$key"
  flush || true # 发不出去就留在队列里，下一轮 flush 再试
}

drop() {
  local f
  for f in "$DIR"/queue/*; do
    [ -f "$f" ] || continue
    case $(basename "$f" | cut -d- -f2-) in "$1"*) rm -f "$f" ;; esac
  done
}

case ${1:-} in
  send) shift; [ $# -ge 3 ] || { log "用法：send <级别> <键> <标题> [正文]"; exit 2; }; send "$@" ;;
  flush) flush ;;
  drop) drop "${2:?键前缀}" ;;
  test)
    [ -n "$KEY" ] || { log "没有 $CONF 或里面没有 NOTIFY_KEY"; exit 1; }
    if push "凑局：测试通知" "能收到这条，说明凑局出事时的微信提醒配好了。"; then log "测试消息已发出"; else log "测试消息没发出去，检查 key"; exit 1; fi
    ;;
  *) log "用法：couju-notify send|flush|drop|test"; exit 2 ;;
esac
