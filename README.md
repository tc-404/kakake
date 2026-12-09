# 咔咔珂（kakake）

[![version](https://img.shields.io/badge/version-0.7.1--beta.2-2dd4bf?style=flat-square)](https://github.com/tc-404/kakake/releases)
[![license](https://img.shields.io/badge/license-MIT-2dd4bf?style=flat-square)](./LICENSE)
[![release](https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Releases-0ea5e9?style=flat-square&logo=github&logoColor=white)](https://github.com/tc-404/kakake/releases/latest)

简体中文 | [English](./README.en-US.md)

本地部署的多平台机器人插件框架。基于各平台官方开放接口连接 OneBot（NapCat）、QQ 官方机器人、KOOK、Telegram Bot，另支持微信 AI×BOT（非官方接入）；提供 Web 控制台管理连接、插件与统一 API 代理，兼容 NapCat 插件规范。

不实现私有登录协议，不是协议端，与 NoneBot / AstrBot / Koishi 等项目无隶属关系。

## 安装与运行

[下载最新发行版](https://github.com/tc-404/kakake/releases/latest)

| 方式 | 适用平台 | 操作 |
| --- | --- | --- |
| 便携包 | Windows / Linux x64 | 下载 zip，解压后运行 `启动.bat` 或 `./启动.sh`，内置 Node |
| 单文件 EXE | Windows | 下载 `.exe` 双击运行 |
| Android APK | Android 11+ arm64 | 安装 `kakake-android-arm64.apk`，无需电脑与 Node |
| 源码版 | Windows / Linux / macOS / Termux | 需 Node ≥ 20，推荐 22 LTS |

源码版：

```bash
git clone https://github.com/tc-404/kakake.git
cd kakake
npm install
npm start
```

Windows 可直接双击 `start.bat`；`start.bat force` 强制重建 Web 控制台。

启动后打开 `http://127.0.0.1:8787`，登录密钥在 `data/auth-key.json`。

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

机器上装了 mk 脚本的话，咔咔珂的安装、启动、停止、重启和开机自启都建议在 mk 菜单里操作。mk 统一管理 NapCat 和咔咔珂，省得两套自启抢着拉进程。

mk 脚本就在本仓库根目录（`mk` 文件，和 `kakake.sh` 同一个仓库）。还没装的话，从 GitHub 源仓库下载运行：

```bash
curl -fsSL -o mk.sh https://raw.githubusercontent.com/tc-404/kakake/main/mk && sudo bash mk.sh
```

进菜单后选咔咔珂相关条目，按提示安装和启动即可。

`kakake` 菜单里的「服务管理 / 开机自启」是给**没装** mk 的环境用的独立方案。两套自启不要同时开，否则会重复拉起进程。

`kakake` 的「开机自启」只管理咔咔珂自己的 `kakake.service`（Linux）或 Termux:Boot 脚本，源码版和便携版都适用，不影响 mk 或 NapCat 的自启；关闭自启时会同时停止当前服务。

## 配置与数据

数据全部保存在本地：

| 路径 | 内容 |
| --- | --- |
| `data/config.json` | 监听地址、端口、日志级别、API 超时 |
| `data/auth-key.json` | 后台登录密钥 |
| `data/connections.json` | 连接配置与 token |
| `data/plugins.json` | 插件状态 |
| `plugins/` | 插件安装目录 |
| `plugins_two/` | 按账号隔离的插件运行副本 |
| `log/` | 运行日志 |

Web 控制台默认监听 `0.0.0.0:8787`。控制台端口与 OneBot 监听端口是两回事。

不要公开 `data/`，也不要把它提交到仓库。

## 更新

源码版和便携版支持应用内更新；Linux 安装也可用 `kakake.sh --update`。单文件 EXE 和 Android APK 需下载新版覆盖安装。更新会保留 `data/`、`log/`、`plugins/`、`plugins_two/`。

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

后端为 Node.js + NestJS + TypeScript，前端为 Vite + React，实时通信用 `ws`。需要 Node ≥ 20，推荐 24 LTS。安装脚本只在找不到 Node 20+ 时才询问安装私有 Node 24.23.0，放在 `/opt/kakake-node`（不塞进应用目录）；便携版内置 24.23.0。

```bash
npm install
npm start              # 构建 Web 并启动
npm run dev            # 后端热重载
npm run dev:web        # Web 开发服务
npm test               # 运行测试
npm run build:web      # 仅构建 Web 控制台
npm run build          # 构建 Web + 服务端
npm run check:proxy    # 检查统一 API 代理注册表
```

常用环境变量：

| 变量 | 说明 |
| --- | --- |
| `KAKAKE_FORCE_WEB_BUILD=1` | 强制重建 Web |
| `KAKAKE_VERBOSE_BOOT=1` | 显示安装与构建过程 |
| `KAKAKE_BOOTSTRAP_DRY_RUN=1` | 只检查依赖，不启动服务 |
| `KAKAKE_NO_WEB=1` | 不托管 Web 控制台 |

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
