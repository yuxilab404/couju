#!/usr/bin/env bash
# 在 miao 上部署一个构建包（ADR-0005）。由 couju-poll 调用，也可以手动：
#   miao-deploy.sh /path/to/couju.tar.gz
# 只改前端：换静态文件，不重启。服务端有变化：不等任何人，直接换容器（ADR-0006）。
# 旧进程收到 SIGTERM 时把房间表写到 data/rooms-handoff.json，新进程读回，大家重连后接着打；失败回滚。
set -euo pipefail

ROOT=${COUJU_ROOT:-/var/lib/couju}
TARBALL=$1

log() { echo "[couju-deploy] $*"; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar xzf "$TARBALL" -C "$work"
src="$work/couju"
sha=$(cat "$src/BUILD_ID")
mkdir -p "$ROOT/data" "$ROOT/web/releases" "$ROOT/backups"
[ -f "$ROOT/env" ] || { log "缺少 $ROOT/env"; exit 1; }

# 出事通知的两个脚本跟着每次部署更新（couju-poll 每轮调用它们）。先装，后面回滚时就能用上。
install_tools() {
  mkdir -p "$ROOT/bin"
  local f
  for f in couju-notify couju-watch; do
    [ -f "$src/$f.sh" ] || continue
    cp "$src/$f.sh" "$ROOT/bin/.$f.tmp" && chmod 755 "$ROOT/bin/.$f.tmp" && mv -f "$ROOT/bin/.$f.tmp" "$ROOT/bin/$f"
  done
  # couju-poll 装在 /usr/local/bin，要 sudo，不自动换；包里的新版放在旁边，变了就在日志里提醒
  if [ -f "$src/couju-poll.sh" ]; then
    cp "$src/couju-poll.sh" "$ROOT/bin/couju-poll.sh"
    cmp -s "$src/couju-poll.sh" /usr/local/bin/couju-poll 2>/dev/null ||
      log "couju-poll 有新版本，需要手动装：sudo install -m 755 $ROOT/bin/couju-poll.sh /usr/local/bin/couju-poll"
  fi
}
install_tools
notify() { [ -x "$ROOT/bin/couju-notify" ] && "$ROOT/bin/couju-notify" send "$@"; return 0; }

running() { docker ps -q -f 'name=^couju$' | grep -q .; }

health() {
  curl -fsS --max-time 3 http://127.0.0.1:8790/api/health 2>/dev/null
}

backup_db() {
  [ -f "$ROOT/data/couju.db" ] && running || return 0
  local name="couju-$(date +%Y%m%d-%H%M%S)-$sha.db"
  docker exec couju node --disable-warning=ExperimentalWarning -e \
    "new (require('node:sqlite').DatabaseSync)('/data/couju.db').exec(\"VACUUM INTO '/data/.backup.db'\")"
  mv "$ROOT/data/.backup.db" "$ROOT/backups/$name"
  ls -1t "$ROOT/backups"/couju-*.db 2>/dev/null | tail -n +11 | xargs -r rm -f
  log "数据库已备份 $name"
}

swap_web() {
  if [ ! -d "$ROOT/web/releases/$sha" ]; then
    cp -r "$src/web" "$ROOT/web/releases/.tmp-$sha"
    mv "$ROOT/web/releases/.tmp-$sha" "$ROOT/web/releases/$sha"
  fi
  ln -sfn "releases/$sha" "$ROOT/web/.current-tmp"
  mv -Tf "$ROOT/web/.current-tmp" "$ROOT/web/current"
  log "前端已切到 $sha"
}

run_container() {
  docker run -d --name couju --restart unless-stopped \
    --memory 256m --memory-swap 256m \
    -p 127.0.0.1:8790:8790 \
    --env-file "$ROOT/env" -e COUJU_BUILD_ID="$sha" \
    -v "$ROOT/data:/data" -v "$ROOT/web:/web:ro" \
    --log-opt max-size=10m --log-opt max-file=3 \
    "$1" >/dev/null
}

# 用 docker stop 发 SIGTERM，让进程写好交接文件再退出；rm -f 是直接 SIGKILL，房间会丢
stop_container() {
  docker stop -t 10 couju >/dev/null 2>&1 || true
  docker rm -f couju >/dev/null 2>&1 || true
}

wait_healthy() {
  for _ in $(seq 1 20); do
    health >/dev/null && return 0
    sleep 1
  done
  return 1
}

new_hash=$(sha256sum "$src/server.mjs" | cut -c1-16)
cur_hash=$(docker inspect -f '{{index .Config.Labels "couju.server"}}' couju 2>/dev/null || true)

if [ "$new_hash" = "$cur_hash" ]; then
  log "服务端没变，只换前端"
  backup_db
  swap_web
else
  log "服务端有变化（${cur_hash:-无} → $new_hash），构建镜像"
  docker build -q -t "couju:$new_hash" --label "couju.server=$new_hash" -f "$src/Dockerfile" "$src" >/dev/null
  backup_db
  prev=$(docker inspect -f '{{.Config.Image}}' couju 2>/dev/null || true)
  prev_web=$(readlink "$ROOT/web/current" 2>/dev/null || true)
  stop_container
  # 先换前端再起新服务端，二者版本一致
  swap_web
  # docker run 本身失败也要走回滚，不能让 set -e 直接退出、把站停在那儿
  if ! run_container "couju:$new_hash" || ! wait_healthy; then
    log "新版本没起来，回滚到 ${prev:-无}"
    docker logs --tail 50 couju || true
    stop_container
    # 前端也退回去，和旧服务端配套
    if [ -n "$prev_web" ]; then
      ln -sfn "$prev_web" "$ROOT/web/.current-tmp"
      mv -Tf "$ROOT/web/.current-tmp" "$ROOT/web/current"
    fi
    if [ -n "$prev" ] && run_container "$prev" && wait_healthy; then
      log "已回滚到 $prev"
      # couju-poll 不再反复重试这个版本，等下一个
      echo "$sha" > "$ROOT/failed-build"
      notify day "rollback-$sha" "凑局新版本没上去，已自动回滚" "新版本 $sha 的服务端 20 秒内没通过健康检查，已经退回上一个版本，站点正常。这个版本不会再自动重试，修好后合一个新版本就会照常部署。
看日志：journalctl -u couju-deploy --since today"
    else
      # 登记成 couju-watch 的故障状态：之后的健康检查不再重复报"挂了"，恢复时会报"恢复了"
      mkdir -p "$ROOT/notify"
      [ -f "$ROOT/notify/down-since" ] || echo "${COUJU_NOW:-$(date +%s)}" > "$ROOT/notify/down-since"
      notify urgent "rollback-failed-$sha" "凑局线上挂了：回滚也没起来" "新版本 $sha 没起来，退回上一个版本（${prev:-没有上一个版本}）也没通过健康检查，现在站是挂的。
看日志：docker logs --tail 100 couju；journalctl -u couju-deploy --since today"
    fi
    exit 1
  fi
  log "新服务端已运行"
fi

echo "$sha" > "$ROOT/deployed"
rm -f "$ROOT/failed-build"

# 清理：前端保留最近 5 个版本，镜像保留最近 3 个
current=$(readlink "$ROOT/web/current" | sed 's#releases/##')
# 没有可清理的东西时 grep 返回 1，pipefail 下会让整个脚本失败，所以每条都兜住
{ ls -1t "$ROOT/web/releases" | grep -v "^$current$" | tail -n +5 || true; } | while read -r d; do rm -rf "$ROOT/web/releases/$d"; done
in_use=$(docker inspect -f '{{.Config.Image}}' couju 2>/dev/null || true)
{ docker images couju --format '{{.CreatedAt}}	{{.Repository}}:{{.Tag}}' | sort -r | cut -f2 | grep -v "^$in_use$" | tail -n +3 || true; } |
  while read -r t; do docker rmi "$t" >/dev/null 2>&1 || true; done
log "完成：$sha"
