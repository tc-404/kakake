# 咔咔珂（kakake）

[![version](https://img.shields.io/badge/version-0.7.3--rc.1-2dd4bf?style=flat-square)](https://github.com/tc-404/kakake/releases)
[![license](https://img.shields.io/badge/license-MIT-2dd4bf?style=flat-square)](./LICENSE)
[![release](https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Releases-0ea5e9?style=flat-square&logo=github&logoColor=white)](https://github.com/tc-404/kakake/releases/latest)

简体中文 | [English](./README.en-US.md)

本地部署的多平台机器人插件框架。基于各平台官方开放接口连接 OneBot（NapCat）、QQ 官方机器人、KOOK、Telegram Bot，另支持微信 AI×BOT（非官方接入）；提供 Web 控制台管理连接、插件与统一 API 代理，兼容 NapCat 插件规范。

不实现私有登录协议，不是协议端，与 NoneBot / AstrBot / Koishi 等项目无隶属关系。

## 安装与运行

按运行环境选择安装方式；点击下表中的平台名称，可直接下载最新发行版的对应资源：

| 方式 | 适用平台（点击下载最新版） | 说明 |
| --- | --- | --- |
| 便携包 | [Windows x64](https://github.com/tc-404/kakake/releases/latest/download/kakake-win-x64.zip) · [Linux x64](https://github.com/tc-404/kakake/releases/latest/download/kakake-linux-x64.zip) | 解压后运行 `启动.bat` 或 `./启动.sh`；内置 Node 24，无需另装 Node |
| 单文件 EXE | [Windows x64](https://github.com/tc-404/kakake/releases/latest/download/kakake-exe-win-x64.exe) | 下载后双击运行，内置运行环境 |
| Android APK | [Android 11+ arm64](https://github.com/tc-404/kakake/releases/latest/download/kakake-android-arm64.apk) | 安装 `kakake-android-arm64.apk`，无需电脑与 Node |
| 源码版 | [Windows](https://github.com/tc-404/kakake/archive/refs/heads/main.tar.gz) · [Linux](https://github.com/tc-404/kakake/archive/refs/heads/main.tar.gz) · [macOS](https://github.com/tc-404/kakake/archive/refs/heads/main.tar.gz) · [Termux](https://github.com/tc-404/kakake/archive/refs/heads/main.tar.gz) | 需 Node ≥ 20（推荐 24 LTS）；下载的是最新 main 分支源码压缩包，也可用下方 `git clone` |

完整版本列表与发布说明见 [Releases](https://github.com/tc-404/kakake/releases/latest)。Linux 服务器也可以使用下方的一键安装脚本或 mk 脚本（均支持源码版、便携版和 Docker 版）。

### 源码版

```bash
git clone https://github.com/tc-404/kakake.git
cd kakake
npm install
npm start
```

Windows 可直接双击 `start.bat`；`start.bat force` 强制重建 Web 控制台。

启动后打开 `http://127.0.0.1:8787`。首次启动会在终端输出初始登录密钥；登录凭据保存在 `data/auth-key.json`（只保存哈希，不含明文）。

### Docker 部署

服务端镜像为 `ghcr.io/tc-404/kakake`（`linux/amd64` / `linux/arm64`），内置 Node 24 与 sharp，仅包含服务端与 Web 控制台（不含桌面 EXE / Android APK）。首次启动会自动创建数据目录，容器内默认监听 `0.0.0.0:8787`。Docker 版在控制台内不提供应用内在线更新，升级方式见下方[更新](#更新)：拉取新镜像并重建容器。

直接拉取运行（数据保存在 Docker 命名卷）：

```bash
docker run -d --name kakake --restart unless-stopped \
  -p 8787:8787 \
  -v kakake-data:/app/data \
  -v kakake-plugins:/app/plugins \
  -v kakake-plugins-two:/app/plugins_two \
  -v kakake-config:/app/config \
  -v kakake-log:/app/log \
  ghcr.io/tc-404/kakake:latest
```

也可以使用仓库根目录的 [`docker-compose.yml`](./docker-compose.yml)（自动构建镜像并映射端口）：

```bash
docker compose up -d --build
# 调整宿主机端口（默认 8787）：
KAKAKE_HOST_PORT=9000 docker compose up -d
```

#### Docker 配置

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `KAKAKE_INITIAL_PASSWORD` | 无 | 首次启动的初始登录密码。仅在数据卷 / 数据目录中还没有 `data/auth-key.json` 时生效；已有数据卷时忽略，不会修改或重置已有密码。首尾空白会被去掉；首次登录后仍需按流程设置自定义密码。 |
| `KAKAKE_HOST_PORT` | `8787` | `docker compose` 映射到宿主机的端口 |
| `KAKAKE_DATA_ROOT` | `/app` | 容器内数据根目录，保持默认即可 |
| `KAKAKE_TRUSTED_PROXIES` | 无 | 可信反向代理地址（IP 或 CIDR，逗号分隔，如 `127.0.0.1,::1`）。只有 TCP 直连对端命中列表时，登录限速与日志才读取 `X-Forwarded-For` / `X-Real-IP` 作为真实客户端 IP；未配置时忽略所有代理头。配置方法见[HTTPS 远程访问教程](./使用教程/HTTPS远程访问教程.md)。 |

首次启动指定初始密码：

```bash
# docker run：在命令中加入一行
-e KAKAKE_INITIAL_PASSWORD='你的初始密码'

# docker compose
KAKAKE_INITIAL_PASSWORD='你的初始密码' docker compose up -d
```

- **数据存储**：`data/`、`plugins/`、`plugins_two/`、`config/`、`log/` 保存全部业务数据，代码与依赖在镜像内。使用上面的 `docker run` 或 compose 时，它们位于 Docker 命名卷 `kakake-data`、`kakake-plugins`、`kakake-plugins-two`、`kakake-config`、`kakake-log`（实际位置在宿主 Docker 数据目录）。删除/重建容器、升级镜像不会丢数据；`docker compose down` 会保留数据卷，`docker compose down -v`、`docker volume rm` 或 `docker system prune --volumes` 才会删除数据。
- 更换卷名或挂载路径相当于换了一份数据源，旧数据仍留在原卷里，新容器不会读取它。直接用 `docker run` 与用 `docker compose` 默认使用的卷名前缀不同，固定使用一种方式或显式指定同一组卷。
- 修改 `KAKAKE_INITIAL_PASSWORD` 或重启容器不会重置已有密码；忘记密码时删除数据卷中的 `data/auth-key.json` 后重启可重新初始化（或用 mk 菜单 `[13]` 重置）。
- 镜像标签：`latest`、版本标签及 `sha-<短哈希>`；本地构建可执行 `docker build -t kakake:local .`。
- 在 Nginx 等反向代理后面使用时，配置 `KAKAKE_TRUSTED_PROXIES`（`docker run` 加 `-e KAKAKE_TRUSTED_PROXIES=...`，或 `docker compose` 前导出同名变量）。它必须填**咔咔珂看到的代理源地址**：Nginx 与咔咔珂同机（源码/便携部署）通常是 `127.0.0.1`；Docker 映射端口部署时通常是 Docker 网桥网关（如 `172.17.0.1`）；Nginx 与咔咔珂在同一 Docker 网络时填 Nginx 容器 IP 或网段。不确定时先不配置，触发一次登录失败，日志里「来源 x.x.x.x」显示的地址就是代理源地址。Nginx 需用 `$remote_addr` / `$proxy_add_x_forwarded_for` 覆盖 `X-Real-IP` / `X-Forwarded-For`。

### Linux 命令行安装

```bash
curl -fsSL https://raw.githubusercontent.com/tc-404/kakake/main/kakake.sh -o kakake.sh
chmod +x kakake.sh
sudo ./kakake.sh --install
```

依次选择版本形态、下载镜像、正式版或 beta-rc、端口与监听地址，之后在后台安装。选错时输入 `0` 回到上一步，输入 `q` 回到主菜单，不用从头再来。端口留空回退 `8787`，监听地址留空回退 `0.0.0.0`。

安装结束会写入 `kakake` 命令，在控制台输入 `kakake` 可呼出管理菜单：

```bash
kakake                    # 管理菜单，含启动 / 暂停 / 重启、开机自启与运行状态
sudo ./kakake.sh --update # 更新应用
./kakake.sh --status      # 查看安装形态与运行状态
./kakake.sh --self-update # 更新脚本自身
```

### 用 mk 脚本管理（推荐）

已经使用 mk 管理服务器时，咔咔珂的安装、启动、停止、重启和开机自启建议统一在 mk 菜单里操作。mk 同时管理 NapCat 和咔咔珂，避免两套自启服务重复拉起进程。

mk 脚本位于仓库根目录（`mk` 文件，与 `kakake.sh` 在同一仓库）。尚未安装时可执行：

```bash
curl -fsSL -o mk.sh https://raw.githubusercontent.com/tc-404/kakake/main/mk && sudo bash mk.sh
```

进入菜单后选择咔咔珂相关条目，按提示操作即可。咔咔珂菜单 `[2] 安装咔咔珂` 提供三种安装方式：

- `[1] 源码版`、`[2] 便携版`：沿用上文对应的安装目录与运行方式。
- `[3] Docker 版`：拉取 `ghcr.io/tc-404/kakake:latest`，数据直接保存在宿主安装目录（默认 `/root/kakake`）下的 `data/`、`plugins/`、`plugins_two/`、`config/`、`log/`，自动映射端口并显示登录密钥；后续的启动、停止、重启、状态、查看登录密钥和卸载都在同一菜单中完成。

Docker 版可选环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KAKAKE_INITIAL_PASSWORD` | 无 | 首次安装时指定初始登录密码；已有 `data/auth-key.json` 时忽略 |
| `KAKAKE_DOCKER_IMAGE` | `ghcr.io/tc-404/kakake:latest` | 安装使用的镜像 |
| `KAKAKE_DOCKER_NAME` | `kakake` | 容器名 |
| `KAKAKE_TRUSTED_PROXIES` | 无 | 可信反向代理地址（IP/CIDR，逗号分隔），透传给容器用于识别真实客户端 IP |

例如在运行 mk 前执行 `export KAKAKE_INITIAL_PASSWORD='你的初始密码'`，首次选择 Docker 版时就会使用该密码。

**mk Docker 版的数据说明**：重装或升级 Docker 版会用新镜像重建容器，数据目录保持不变，业务数据不会丢失。如果现有容器是手工 `docker run` / compose 创建的命名卷容器或挂载在其他目录，mk 会先把旧容器中的数据迁移到安装目录，再切换新容器（旧卷作为备份保留）。卸载默认只删除容器并保留数据目录，只有第二次确认选择删除时才会清理数据。

**rootless Docker**：mk 会检测 rootless Docker 并跳过把数据目录 `chown` 到 1000:1000，改为以 `--user 0:0`（容器内 root 映射到当前宿主用户）运行容器，避免容器内 `node` 写不进 bind mount 的宿主目录。容器同时带 `--init`，由 tini 转发 `SIGTERM` 并回收插件派生的孤儿进程；`docker stop` / `docker restart` 会让服务端走完整优雅清理。

没有使用 mk 时，`kakake` 命令自带「服务管理 / 开机自启」独立方案；已经使用 mk 时，建议统一用 mk 的菜单，两套自启不要同时开启。`kakake` 的开机自启只管理咔咔珂自身的 `kakake.service`（Linux）或 Termux:Boot 脚本，适用于源码版和便携版，关闭时会同时停止当前服务。

## 配置与数据

数据全部保存在本地：

| 路径 | 内容 |
| --- | --- |
| `data/config.json` | 监听地址、端口、日志级别、API 超时 |
| `data/auth-key.json` | 后台登录凭据（scrypt 哈希） |
| `data/connections.json` | 连接配置与 token |
| `data/plugins.json` | 插件状态 |
| `plugins/` | 插件安装目录 |
| `plugins_two/` | 按账号隔离的插件运行副本 |
| `log/` | 运行日志 |

Web 控制台默认监听 `0.0.0.0:8787`。控制台端口与 OneBot 监听端口是两回事。

Docker 部署时，上述目录位于容器内 `/app/` 下的同名挂载卷（或 mk 安装目录下的宿主目录）。`data/` 可能包含连接 token 与登录凭据，请勿公开或提交到仓库。

## 更新

源码版和便携版支持应用内更新；Linux 安装也可用 `kakake.sh --update`。单文件 EXE 和 Android APK 需下载新版覆盖安装；Docker 版不支持应用内在线更新（控制台只提示新版本），需在宿主机拉取新镜像并重建容器即可，mk 用户可在咔咔珂菜单 `[2]` 中重新选择 Docker 版。更新会保留 `data/`、`log/`、`plugins/`、`plugins_two/`（Docker 版保留对应的挂载卷或宿主目录）。

## 连接

- **OneBot（NapCat 等）**：反向 / 正向 WebSocket，HTTP 上报 / SSE / HTTP 客户端
- **QQ 官方机器人**：Gateway WebSocket 或 HTTPS Webhook
- **KOOK**：Bot Token
- **Telegram Bot**：长轮询或 Webhook，长轮询无需公网地址
- **微信 AI×BOT**：iLink bot_token，非官方接口，风险自负

一般只启用一种连接方式，避免重复收消息。参数与排错见 [`使用教程/连接教程.txt`](./使用教程/连接教程.txt) 和 [`使用教程/Telegram Bot 接入教程.md`](./使用教程/Telegram%20Bot%20接入教程.md)。

## 插件

插件放在 `plugins/`，兼容 NapCat 插件包结构。目录名前缀区分平台：`kakake-`（OneBot）、`GF-`（QQ 官方）、`sssx-plugin-`（双生）、`WX-`（微信）、`ss-plugin-`（KOOK）、`TG-plugin-`（Telegram）、`kz-plugin-`（不绑连接）。按账号隔离的运行副本在 `plugins_two/`。

插件在本机以框架同等权限运行，没有沙箱。只安装可信来源的插件，并自行审查代码。

## 开发

后端为 Node.js + NestJS + TypeScript，前端为 Vite + React，实时通信用 `ws`。需要 Node ≥ 20，推荐 24 LTS。如果本机没有可用的 Node 20+，`kakake.sh` 安装脚本会提示安装私有 Node 24.23.0 到 `/opt/kakake-node`；便携版内置 Node 24.23.0。

```bash
npm install
npm start              # 构建 Web 并启动
npm run dev            # 后端热重载
npm run dev:web        # Web 开发服务
npm test               # 运行测试
npm run build:web      # 仅构建 Web 控制台
npm run build          # 构建 Web + 服务端
npm run check:proxy    # 检查统一 API 代理注册表
docker build -t kakake:local .   # 构建服务端 Docker 镜像（Node 24 + sharp）
```

常用环境变量：

| 变量 | 说明 |
| --- | --- |
| `KAKAKE_FORCE_WEB_BUILD=1` | 强制重建 Web |
| `KAKAKE_VERBOSE_BOOT=1` | 显示安装与构建过程 |
| `KAKAKE_BOOTSTRAP_DRY_RUN=1` | 只检查依赖，不启动服务 |
| `KAKAKE_NO_WEB=1` | 不托管 Web 控制台 |
| `KAKAKE_INITIAL_PASSWORD` | 首次启动指定初始登录密码（`data/auth-key.json` 已存在时忽略） |
| `KAKAKE_TRUSTED_PROXIES` | 可信反向代理 IP/CIDR 列表（逗号分隔），用于反代后的真实客户端 IP 识别 |

打包脚本：`打包.bat`（Windows / Linux 便携包）、`EXE程序打包.bat`（单文件 EXE）、`Android打包.bat`（APK，需 Android SDK / JDK）。

## 文档

- [`使用教程/连接教程.txt`](./使用教程/连接教程.txt) — 连接配置与参数
- [`使用教程/Telegram Bot 接入教程.md`](./使用教程/Telegram%20Bot%20接入教程.md) — BotFather、Webhook、反代、插件侧事件
- `使用教程/插件开发/` — 各平台插件开发示例
- `使用教程/01-Windows 使用教程.txt`、`02-macOS 使用教程.txt`、`03-Linux 使用教程.txt`、`04-Termux 安卓手机 使用教程.txt`
- [`使用教程/MK工具教程.txt`](./使用教程/MK工具教程.txt) — Linux 服务器上的 mk 工具
- [`src/proxy/README.md`](./src/proxy/README.md) — 统一 API 代理层
- [`使用教程/外放API对接文档.md`](./使用教程/外放API对接文档.md) — HTTP 外放接口

## 许可与声明

MIT License，见 [LICENSE](./LICENSE)。

本项目为本地部署工具，不托管账号与聊天数据，不收集或上传密钥。合规与账号安全由使用者自行负责；自动化运行存在账号风险，微信 AI×BOT 属非官方接入，风险更高。项目与腾讯 QQ、微信、KOOK、Telegram、NapCat 等平台无隶属或官方授权。
