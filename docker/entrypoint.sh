#!/bin/sh
# kakake 容器入口：准备运行时目录后启动服务端。
# 数据根目录由 KAKAKE_DATA_ROOT 指定（镜像内默认 /app），
# data / log / plugins / plugins_two / config 都应落在挂载卷上。
set -eu

cd /app

# 首次启动时目录可能不存在；挂载为空卷时也确保存在。
mkdir -p data log plugins plugins_two config

# 应用内「一键更新」在套用更新后会以退出码 86 请求重启；
# 容器里照便携版的逻辑循环一次，避免进程直接退出。
while :; do
  set +e
  node packages/server/main.mjs
  status=$?
  set -e
  if [ "$status" = "86" ]; then
    echo "[kakake] 应用暂存的在线更新..."
    if [ -f scripts/apply-update.mjs ]; then
      node scripts/apply-update.mjs || true
    fi
    continue
  fi
  exit "$status"
done
