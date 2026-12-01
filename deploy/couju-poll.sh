#!/usr/bin/env bash
# 装在 miao 的 /usr/local/bin/couju-poll，由 systemd 定时器每 2 分钟跑一次。
# 先查线上健康（couju-watch），再检查 GitHub 上 deploy 这个 Release 的 BUILD_ID，有新版本就下载、校验、部署。
# 不需要任何密钥：仓库公开，CI 用自带的 GITHUB_TOKEN 发布。
# 这个文件改了要手动重装一次（见 deploy/README.md）；couju-watch / couju-notify 由每次部署自动更新。
set -euo pipefail

ROOT=${COUJU_ROOT:-/var/lib/couju}
BASE=https://github.com/yuxilab404/couju/releases/download/deploy

# 出事通知（deploy/couju-watch.sh）。它自己出错也不能挡住部署。
watch() {
  [ -x "$ROOT/bin/couju-watch" ] || return 0
  timeout 120 "$ROOT/bin/couju-watch" "$@" || true
}

watch tick

latest=$(curl -fsSL --max-time 20 "$BASE/BUILD_ID" 2>/dev/null | tr -d '[:space:]') || exit 0
[ -n "$latest" ] || exit 0
if [ "$latest" = "$(cat "$ROOT/deployed" 2>/dev/null)" ]; then
  watch uptodate
  exit 0
fi
# 回滚过的版本不再每 2 分钟重试一遍（每次都要停一次容器、断一次线），已经通知过了，等下一个版本。
# 想手动再试一次：rm /var/lib/couju/failed-build
if [ "$latest" = "$(cat "$ROOT/failed-build" 2>/dev/null)" ]; then
  watch uptodate
  exit 0
fi
watch pending "$latest"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# GitHub 的文件下载地址从国内时通时断（docs/pitfalls.md #3）：短连接超时 + 多次重试
# （miao 是 Ubuntu 20.04，curl 7.68 没有 --retry-all-errors，用循环重试）
dl() {
  for _ in 1 2 3 4 5; do
    curl -fsSL --connect-timeout 15 --max-time 90 -o "$1" "$2" && return 0
    sleep 5
  done
  return 1
}
dl "$tmp/couju.tar.gz" "$BASE/couju.tar.gz" || { watch pending "$latest" "下载构建包失败"; exit 1; }
dl "$tmp/couju.tar.gz.sha256" "$BASE/couju.tar.gz.sha256" || { watch pending "$latest" "下载校验文件失败"; exit 1; }
(cd "$tmp" && sha256sum -c couju.tar.gz.sha256 >/dev/null) || { echo "[couju-poll] 校验失败"; watch pending "$latest" "sha256 校验没过"; exit 1; }
tar xzf "$tmp/couju.tar.gz" -C "$tmp" couju/BUILD_ID couju/miao-deploy.sh
[ "$(cat "$tmp/couju/BUILD_ID")" = "$latest" ] || { echo "[couju-poll] 包里的版本和 BUILD_ID 不一致，跳过"; watch pending "$latest" "包里的版本和 BUILD_ID 不一致"; exit 0; }
echo "[couju-poll] 发现新版本 $latest"
bash "$tmp/couju/miao-deploy.sh" "$tmp/couju.tar.gz" || { watch pending "$latest" "部署脚本出错"; exit 1; }
watch uptodate
