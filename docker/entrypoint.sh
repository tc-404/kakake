#!/bin/sh
# kakake 容器入口：准备运行时目录后启动服务端。
# 数据根目录由 KAKAKE_DATA_ROOT 指定（镜像内默认 /app），
# data / log / plugins / plugins_two / config 都应落在挂载卷上。
set -eu

cd /app

# 首次启动时目录可能不存在；挂载为空卷时也确保存在。
mkdir -p data log plugins plugins_two config

# 标记运行形态：launch-mode.ts 据此识别为 docker 版并关闭应用内在线更新
# （镜像里没有 bootstrap / 便携 runtime，不标记会被误判成源码版）。
export KAKAKE_DOCKER=1

# 直接 exec，让 node 成为 PID 1（带 --init 时为 init 的直接子进程）：
# - docker stop / restart 的 SIGTERM 能送达 node，触发优雅清理与插件 plugin_cleanup；
# - Docker 版的升级方式是拉新镜像重建容器，不在这里做退出码 86 的应用内更新循环。
exec node packages/server/main.mjs
