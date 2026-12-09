#!/usr/bin/env bash
# kakake.sh —— 咔咔珂（kakake）专属 Linux / Termux 安装与管理脚本
#
# 用法:
#   bash kakake.sh                      交互式菜单
#   sudo bash kakake.sh --install       安装（可配 --edition / --tag / --mirror / --yes）
#   sudo bash kakake.sh --update        更新咔咔珂
#   bash kakake.sh --status             查看状态
#   sudo bash kakake.sh --autostart     管理开机自启
#   bash kakake.sh --self-update        更新 kakake.sh 自身
#
# 设计目标：不依赖 mk，彩色 TUI、交互菜单、进度提示、GitHub Releases 验签、保留用户数据。

set -uo pipefail
IFS=$'\n\t'

readonly SCRIPT_VERSION="1.2.8"
readonly GH_REPO="tc-404/kakake"
readonly GH_API="https://api.github.com/repos/${GH_REPO}"
readonly GH_RELEASE="https://github.com/${GH_REPO}/releases"
readonly RAW_BASE="https://raw.githubusercontent.com/${GH_REPO}/main"
readonly UPDATE_URL="${RAW_BASE}/kakake.sh"
readonly SIGN_KEY_ID="kakake-2026"
readonly SIGN_PUB_B64='MCowBQYDK2VwAyEAi8HqXWglxnFU9wRglCCd468qC9gFbNEK9juVix+4sK8='
readonly NODE_VERSION="24.23.0"

# 可由命令行覆盖
CLI_EDITION=""
CLI_TAG=""
CLI_MIRROR=""
CLI_YES=0
CLI_ALLOW_UNSIGNED=0
WANT_PRERELEASE=0
WANT_REPO_HEAD=0
REPO_BRANCH="${KAKAKE_REPO_BRANCH:-main}"
FORCE_NODE_INSTALL=0
BG_PORT=8787
BG_HOST="0.0.0.0"
BG_UNSIGNED=0
NODE_HOME="${KAKAKE_NODE_HOME:-}"
LEGACY_KAKAKE_HOME=""

SELF_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/$(basename "${BASH_SOURCE[0]}")"
IS_TERMUX=0
ARCH_TOKEN="other"
KAKAKE_HOME="${KAKAKE_HOME:-}"
SELECTED_MIRROR="github"
AUTO_YES=0
ALLOW_UNSIGNED=0
CURRENT_EDITION="unknown"

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/kakake-sh.XXXXXX" 2>/dev/null || true)"
if [[ -z "$WORK_TMP" ]]; then
  WORK_TMP="/tmp/kakake-sh.$$"
  mkdir -p "$WORK_TMP" 2>/dev/null || true
fi
trap 'rm -rf "$WORK_TMP" 2>/dev/null || true' EXIT

# ---------------------------------------------------------------------------
# 颜色 / UI
# ---------------------------------------------------------------------------
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  C_RESET=$'\033[0m';  C_BOLD=$'\033[1m';  C_DIM=$'\033[2m'
  C_RED=$'\033[31m';   C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'
  C_CYAN=$'\033[36m';  C_BLUE=$'\033[34m';  C_MAGENTA=$'\033[35m'
  C_BG_CYAN=$'\033[46m'
else
  C_RESET=''; C_BOLD=''; C_DIM=''; C_RED=''; C_GREEN=''
  C_YELLOW=''; C_CYAN=''; C_BLUE=''; C_MAGENTA=''; C_BG_CYAN=''
fi

ui_line() { printf '%s%s%s\n' "$C_DIM" "────────────────────────────────────────────" "$C_RESET"; }

ui_title() {
  local text="$1"
  printf '\n'
  printf '%s╭──────────────────────────────────────────────╮%s\n' "$C_CYAN" "$C_RESET"
  printf '%s│%s %s%s%s\n' "$C_CYAN" "$C_RESET" "$C_BOLD" "$text" "$C_RESET"
  printf '%s│%s %s脚本 v%s%s\n' "$C_CYAN" "$C_RESET" "$C_DIM" "$SCRIPT_VERSION" "$C_RESET"
  printf '%s╰──────────────────────────────────────────────╯%s\n' "$C_CYAN" "$C_RESET"
}

ui_item() {
  printf '  %s[%s]%s %s\n' "$C_CYAN" "$1" "$C_RESET" "$2"
}

ui_kv() {
  printf '  %s%-16s%s %s\n' "$C_DIM" "$1" "$C_RESET" "$2"
}

# 彩色阶段进度条：不逐项打印复制文件，只展示整体阶段。
progress_bar() {
  local pct="$1" label="${2:-进度}" width=26 filled i
  (( pct < 0 )) && pct=0
  (( pct > 100 )) && pct=100
  filled=$(( pct * width / 100 ))
  printf '\r%s%s%s [' "$C_BOLD" "$label" "$C_RESET"
  for (( i = 0; i < width; i++ )); do
    if (( i < filled )); then
      printf '%s█%s' "$C_GREEN" "$C_RESET"
    else
      printf '%s░%s' "$C_DIM" "$C_RESET"
    fi
  done
  printf '] %s%3d%%%s' "$C_CYAN" "$pct" "$C_RESET"
  (( pct == 100 )) && printf '\n'
  return 0
}

info()  { printf '%s[INFO]%s %s\n'    "$C_BLUE"   "$C_RESET" "$*"; }
ok()    { printf '%s[ OK ]%s %s\n'    "$C_GREEN"  "$C_RESET" "$*"; }
warn()  { printf '%s[WARN]%s %s\n'    "$C_YELLOW" "$C_RESET" "$*"; }
error() { printf '%s[ERROR]%s %s\n'   "$C_RED"    "$C_RESET" "$*" >&2; }

# 不再强制“按回车继续”：菜单操作完直接回到上层，少按一次无意义的回车。
press_enter() { :; }

STDIN_EOF=0

read_choice() {
  local __var="$1" prompt="${2:-请选择}"
  printf '%s%s%s ' "$C_BOLD" "$prompt" "$C_RESET"
  local reply=""
  IFS= read -r reply || { reply=""; [[ -t 0 ]] || STDIN_EOF=1; }
  printf -v "$__var" '%s' "$reply"
}

# 菜单选择专用：只接受给定选项（0/q 永远放行），其余输入重新问。
# 非交互 stdin 不做循环，避免管道/EOF 时死循环。
read_choice_strict() {
  local __var="$1" prompt="$2" allowed="$3" c=""
  if [[ ! -t 0 ]]; then
    read_choice "$__var" "$prompt"
    return 0
  fi
  while :; do
    read_choice c "$prompt"
    case "$c" in
      0|q|Q) printf -v "$__var" '%s' "$c"; return 0 ;;
    esac
    case " $allowed " in
      *" $c "*) printf -v "$__var" '%s' "$c"; return 0 ;;
    esac
    warn "无效选择: $c，请重新输入"
  done
}

# 风险确认：绝不因 --yes / 后台 AUTO_YES 自动放行；非交互 EOF 走默认值。
confirm_risk() {
  local prompt="$1" default="${2:-N}" ans=""
  if [[ ! -t 0 ]]; then
    IFS= read -r ans || ans=""
    ans="${ans:-$default}"
    case "$ans" in
      y|Y|yes|YES|Yes) return 0 ;;
      *) return 1 ;;
    esac
  fi
  while :; do
    printf '%s [%s]: ' "$prompt" "$default"
    IFS= read -r ans || ans=""
    ans="${ans:-$default}"
    case "$ans" in
      y|Y|yes|YES|Yes) return 0 ;;
      n|N|no|NO|No) return 1 ;;
      *) warn "无效输入，请输入 y 或 n" ;;
    esac
  done
}

ask_yes_no() {
  local prompt="$1" default="${2:-N}" ans=""
  (( AUTO_YES == 1 )) && return 0
  if [[ ! -t 0 ]]; then
    IFS= read -r ans || ans=""
    ans="${ans:-$default}"
    case "$ans" in
      y|Y|yes|YES|Yes) return 0 ;;
      *) return 1 ;;
    esac
  fi
  while :; do
    printf '%s [%s]: ' "$prompt" "$default"
    IFS= read -r ans || ans=""
    ans="${ans:-$default}"
    case "$ans" in
      y|Y|yes|YES|Yes) return 0 ;;
      n|N|no|NO|No) return 1 ;;
      *) warn "无效输入，请输入 y 或 n" ;;
    esac
  done
}

# 向导导航返回值：0=继续，1=取消任务，2=返回上一步，3=否
readonly NAV_OK=0 NAV_CANCEL=1 NAV_BACK=2 NAV_NO=3

# 简版 yes/no：只显示 [Y/n] 或 [y/N]。仍支持 0=上一步、q=主菜单，但不再每次啰嗦提示。
step_yes_no() {
  local prompt="$1" default="${2:-N}" ans="" mark=""
  (( AUTO_YES == 1 )) && return "$NAV_OK"
  if [[ "$default" =~ ^[Yy] ]]; then mark="Y/n"; else mark="y/N"; fi
  while :; do
    printf '%s%s [%s]: ' "$C_BOLD" "$prompt" "$mark" "$C_RESET"
    IFS= read -r ans || ans=""
    case "$ans" in
      0)   return "$NAV_BACK" ;;
      q|Q) return "$NAV_CANCEL" ;;
    esac
    [[ -n "$ans" ]] || ans="$default"
    case "$ans" in
      y|Y|yes|YES|Yes) return "$NAV_OK" ;;
      n|N|no|NO|No) return "$NAV_NO" ;;
      *) warn "无效输入，请输入 y 或 n" ;;
    esac
  done
}

# 不在每一步重复贴导航快捷键：菜单顶部说明一次即可，这里保持静默。
nav_hint() { :; }

spinner_start() {
  local label="$1"
  [[ -t 1 ]] || return 0
  local frames=('⠋' '⠙' '⠹' '⠸' '⠼' '⠴' '⠦' '⠧' '⠇' '⠏')
  (
    local i=0
    while :; do
      printf '\r%s%s%s %s' "$C_CYAN" "${frames[$((i % 10))]}" "$C_RESET" "$label"
      i=$((i + 1))
      sleep 0.08
    done
  ) &
  SPINNER_PID=$!
}

spinner_stop() {
  if [[ -n "${SPINNER_PID:-}" ]]; then
    kill "$SPINNER_PID" 2>/dev/null || true
    wait "$SPINNER_PID" 2>/dev/null || true
    SPINNER_PID=""
  fi
  [[ -t 1 ]] && printf '\r\033[K'
}

# ---------------------------------------------------------------------------
# 环境识别
# ---------------------------------------------------------------------------
detect_termux() {
  [[ -n "${TERMUX_VERSION:-}" ]] && return 0
  [[ "${PREFIX:-}" == *com.termux* ]] && return 0
  [[ -d /data/data/com.termux/files/usr ]] && return 0
  return 1
}

detect_env() {
  detect_termux && IS_TERMUX=1
  # 老版 MK 脚本：root 固定装在 /root/kakake，普通用户在自己家目录
  if [[ $EUID -eq 0 ]]; then
    LEGACY_KAKAKE_HOME="/root/kakake"
  else
    LEGACY_KAKAKE_HOME="${HOME:-/root}/kakake"
  fi
  case "$(uname -m)" in
    x86_64|amd64) ARCH_TOKEN="x64" ;;
    aarch64|arm64) ARCH_TOKEN="arm64" ;;
    *) ARCH_TOKEN="other" ;;
  esac

  if [[ -z "$KAKAKE_HOME" ]]; then
    if [[ $EUID -eq 0 ]]; then
      KAKAKE_HOME="/opt/kakake"
    else
      KAKAKE_HOME="${LEGACY_KAKAKE_HOME}"
      warn "未指定 KAKAKE_HOME，使用用户目录: $KAKAKE_HOME（系统服务安装建议 sudo）"
    fi
  fi

  # 私有 Node 独立于应用目录，统一放 /opt/kakake-node（非 root 退回用户目录）
  if [[ -z "$NODE_HOME" ]]; then
    if [[ $EUID -eq 0 && -d /opt ]]; then
      NODE_HOME="/opt/kakake-node"
    else
      NODE_HOME="${HOME:-/root}/.local/kakake-node"
    fi
  fi

  if (( IS_TERMUX == 1 )); then
    readonly TERMUX_PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
    KAKAKE_HOME="${KAKAKE_HOME:-${HOME}/kakake}"
  fi
}

require_cmd() {
  local c
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 || { error "缺少命令: $c"; return 1; }
  done
}

is_portable_supported() {
  (( IS_TERMUX == 0 )) && [[ "$ARCH_TOKEN" == "x64" ]]
}

# ---------------------------------------------------------------------------
# 版本形态 / 路径
# ---------------------------------------------------------------------------
detect_edition() {
  if [[ -f "$KAKAKE_HOME/scripts/bootstrap.mjs" ]]; then
    CURRENT_EDITION="source"
  elif [[ -f "$KAKAKE_HOME/packages/server/main.mjs" ]] && \
       { [[ -x "$KAKAKE_HOME/runtime/bin/node" ]] || [[ -f "$KAKAKE_HOME/runtime/node.exe" ]]; }; then
    CURRENT_EDITION="portable"
  else
    CURRENT_EDITION="unknown"
  fi
  printf '%s' "$CURRENT_EDITION"
}

edition_label() {
  case "$1" in
    source) printf '源码版' ;;
    portable) printf '便携版（内置 Node）' ;;
    *) printf '未安装' ;;
  esac
}

entry_script() {
  if [[ "$CURRENT_EDITION" == "portable" && -f "$KAKAKE_HOME/启动.sh" ]]; then
    printf '%s' "$KAKAKE_HOME/启动.sh"
  else
    printf '%s' "$KAKAKE_HOME/start.sh"
  fi
}

current_version() {
  local v=""
  if [[ -f "$KAKAKE_HOME/data/installed-build.json" ]]; then
    v="$(grep -o '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$KAKAKE_HOME/data/installed-build.json" 2>/dev/null | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
  fi
  if [[ -z "$v" && -f "$KAKAKE_HOME/package.json" ]]; then
    v="$(grep -o '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$KAKAKE_HOME/package.json" 2>/dev/null | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
  fi
  printf '%s' "${v:-未知}"
}

# ---------------------------------------------------------------------------
# 镜像与 HTTP
# ---------------------------------------------------------------------------
mirror_prefix() {
  case "$SELECTED_MIRROR" in
    gh_proxy) printf 'https://gh-proxy.com/' ;;
    catmak)   printf 'https://gh.catmak.name/' ;;
    ghfast)   printf 'https://ghfast.top/' ;;
    *)        printf '' ;;
  esac
}

prefix_url() { printf '%s%s' "$(mirror_prefix)" "$1"; }

prefixed_release_url() {
  local tag="$1" asset="$2"
  prefix_url "${GH_RELEASE}/download/${tag}/${asset}"
}

prefixed_api_url() {
  local path="$1"
  prefix_url "${GH_API}${path}"
}

http_get() {
  local url="$1" dest="$2" label="${3:-请求}" pfx=""
  pfx="$(mirror_prefix)"
  mkdir -p "$(dirname "$dest")" 2>/dev/null || true
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 12 --max-time 120 \
      -A "kakake.sh/${SCRIPT_VERSION}" -o "$dest" "$url" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q -U "kakake.sh/${SCRIPT_VERSION}" --tries=2 --timeout=30 -O "$dest" "$url" 2>/dev/null
  else
    error "需要 curl 或 wget 才能${label}"
    return 1
  fi
}

http_download() {
  local url="$1" dest="$2" label="${3:-下载}"
  mkdir -p "$(dirname "$dest")" 2>/dev/null || true
  rm -f "$dest" "$dest.part" 2>/dev/null || true
  spinner_start "正在${label}..."
  local rc=1
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --retry-delay 1 --connect-timeout 12 --max-time 900 \
      -A "kakake.sh/${SCRIPT_VERSION}" -o "$dest.part" "$url" 2>/dev/null && rc=0
  elif command -v wget >/dev/null 2>&1; then
    wget -q -U "kakake.sh/${SCRIPT_VERSION}" --tries=3 --timeout=60 \
      -O "$dest.part" "$url" 2>/dev/null && rc=0
  else
    spinner_stop
    error "需要 curl 或 wget 才能${label}"
    return 1
  fi
  spinner_stop
  if (( rc != 0 )) || [[ ! -s "$dest.part" ]]; then
    rm -f "$dest.part" 2>/dev/null || true
    error "${label}失败: $url"
    return 1
  fi
  mv -f "$dest.part" "$dest"
  local size=""
  size="$(du -h "$dest" 2>/dev/null | awk '{print $1}')"
  ok "${label}完成（${size:-未知大小}）"
}

probe_mirror() {
  local url
  url="$(prefixed_api_url '/releases/latest')"
  if command -v curl >/dev/null 2>&1; then
    curl -L -s -o /dev/null -w '%{time_total}' --connect-timeout 5 --max-time 8 "$url" 2>/dev/null || printf '999'
  else
    printf '999'
  fi
}

choose_mirror() {
  local wizard="${1:-0}"
  if (( AUTO_YES == 1 )); then
    [[ -n "$SELECTED_MIRROR" ]] || SELECTED_MIRROR="github"
    ok "镜像: $SELECTED_MIRROR（--yes，跳过选择）"
    return "$NAV_OK"
  fi
  ui_title "选择下载镜像"
  local -a ids=(github gh_proxy catmak ghfast)
  local -a labels=(
    "GitHub 官方（国际 / 港澳台）"
    "gh-proxy.com（大陆加速）"
    "gh.catmak.name（大陆加速）"
    "ghfast.top（大陆加速）"
  )
  local -a times=("测速中..." "测速中..." "测速中..." "测速中...")
  local interactive=0 i t disp up down
  local best_idx=0 best_t="999"
  local original_mirror="${SELECTED_MIRROR:-${ids[0]}}"
  [[ -t 1 ]] && interactive=1

  local mirror_row
  mirror_row() {
    printf '  %s[%s]%s %-26s %s%s%s\n' \
      "$C_CYAN" "$(( $1 + 1 ))" "$C_RESET" "${labels[$1]}" \
      "$C_DIM" "${2:-}" "$C_RESET"
  }

  if (( interactive )); then
    for i in 0 1 2 3; do mirror_row "$i" "${times[$i]}"; done
    ui_item 5 "自动选择最快（按上面的测速结果）"
    ui_line
  fi

  for i in 0 1 2 3; do
    SELECTED_MIRROR="${ids[$i]}"
    t="$(probe_mirror)"
    disp="$(awk -v x="$t" 'BEGIN { if (x+0 >= 9) print "超时"; else printf "%.2fs", x }')"
    times[$i]="$disp"
    if awk -v a="$t" -v b="$best_t" 'BEGIN{exit !(a+0 < b+0)}'; then
      best_t="$t"
      best_idx=$i
    fi
    if (( interactive )); then
      up=$(( 6 - i ))
      down=$(( 5 - i ))
      printf '\033[%dA\r' "$up"
      mirror_row "$i" "$disp"
      (( down > 0 )) && printf '\033[%dB' "$down"
    fi
  done

  if (( ! interactive )); then
    for i in 0 1 2 3; do mirror_row "$i" "${times[$i]}"; done
    ui_item 5 "自动选择最快（按上面的测速结果）"
    ui_line
  fi

  SELECTED_MIRROR="$original_mirror"
  (( wizard )) && nav_hint
  local c=""
  read_choice_strict c "请选择 [1-5]" "1 2 3 4 5"
  case "$c" in
    0) (( wizard )) && return "$NAV_BACK" ;;
    q|Q) (( wizard )) && return "$NAV_CANCEL" ;;
    1) SELECTED_MIRROR="${ids[0]}" ;;
    2) SELECTED_MIRROR="${ids[1]}" ;;
    3) SELECTED_MIRROR="${ids[2]}" ;;
    4) SELECTED_MIRROR="${ids[3]}" ;;
    5) SELECTED_MIRROR="${ids[$best_idx]}"; ok "已选用: $SELECTED_MIRROR" ;;
    *) SELECTED_MIRROR="${SELECTED_MIRROR:-${ids[0]}}" ;;
  esac
  ui_kv "当前镜像" "$SELECTED_MIRROR"
  return "$NAV_OK"
}

choose_release_channel() {
  local wizard="${1:-0}" repo_opt=0 c=""
  [[ "${WIZ_EDITION:-}" == "source" ]] && repo_opt=1
  if (( AUTO_YES == 1 )); then
    WANT_REPO_HEAD=0
    WANT_PRERELEASE=0
    ok "版本通道: 最新正式版（--yes，跳过选择）"
    return "$NAV_OK"
  fi
  ui_title "选择下载版本"
  ui_item 1 "最新正式版"
  ui_item 2 "最新 beta / rc 版（非正式发布）"
  if (( repo_opt )); then
    ui_item 3 "最新仓库（${REPO_BRANCH} 分支最新代码，未发布、无签名）"
  fi
  ui_line
  (( wizard )) && nav_hint
  if (( repo_opt )); then
    read_choice_strict c "请选择 [1-3]" "1 2 3"
  else
    read_choice_strict c "请选择 [1-2]" "1 2"
  fi
  case "$c" in
    0) (( wizard )) && return "$NAV_BACK" ;;
    q|Q) (( wizard )) && return "$NAV_CANCEL" ;;
    3)
      if (( repo_opt )); then
        WANT_REPO_HEAD=1; WANT_PRERELEASE=0
      else
        warn "便携版不支持仓库 HEAD，保持当前选择"
      fi
      ;;
    2) WANT_REPO_HEAD=0; WANT_PRERELEASE=1 ;;
    1) WANT_REPO_HEAD=0; WANT_PRERELEASE=0 ;;
    *) : ;;
  esac
  if (( WANT_REPO_HEAD )); then
    ui_kv "版本通道" "最新仓库 ${REPO_BRANCH}（未发布代码）"
  else
    ui_kv "版本通道" "$([[ $WANT_PRERELEASE -eq 1 ]] && printf '预发布 beta/rc' || printf '正式版')"
  fi
  return "$NAV_OK"
}

# ---------------------------------------------------------------------------
# 版本选择
# ---------------------------------------------------------------------------
declare -a REL_TAGS=()
declare -a REL_PRE=()

fetch_releases() {
  local api_file="$WORK_TMP/releases.json" tags_file="$WORK_TMP/tags.tsv"
  if ! http_get "$(prefixed_api_url '/releases?per_page=10')" "$api_file" "获取版本列表"; then
    return 1
  fi
  REL_TAGS=(); REL_PRE=()
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(1)
for r in data[:10]:
    print("%s\t%s" % (r.get("tag_name", ""), "1" if r.get("prerelease") else "0"))
' "$api_file" > "$tags_file" 2>/dev/null || true
  fi
  if [[ ! -s "$tags_file" ]]; then
    grep -o '"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"' "$api_file" 2>/dev/null \
      | head -10 \
      | sed 's/.*"\([^"]*\)"$/\1/' \
      | awk '{print $0 "\t0"}' > "$tags_file" || true
  fi
  if [[ ! -s "$tags_file" ]]; then
    return 1
  fi
  while IFS=$'\t' read -r tag pre; do
    [[ -n "$tag" ]] || continue
    REL_TAGS+=("$tag")
    REL_PRE+=("$pre")
  done < "$tags_file"
  (( ${#REL_TAGS[@]} > 0 ))
}

pick_tag() {
  local __out="$1" mode="${2:-any}" wizard="${3:-0}" chosen=""
  if [[ -n "$CLI_TAG" ]]; then
    printf -v "$__out" '%s' "$CLI_TAG"
    return 0
  fi
  if (( AUTO_YES == 1 )); then
    fetch_releases || return 1
    case "$mode" in
      prerelease) printf -v "$__out" '%s' "${REL_TAGS[0]}" ;;
      stable)
        local k
        for k in "${!REL_TAGS[@]}"; do
          if [[ "${REL_PRE[$k]}" == "0" && "${REL_TAGS[$k]}" != *-* ]]; then
            printf -v "$__out" '%s' "${REL_TAGS[$k]}"
            break
          fi
        done
        [[ -n "${!__out}" ]] || printf -v "$__out" '%s' "${REL_TAGS[0]}"
        ;;
      *) printf -v "$__out" '%s' "${REL_TAGS[0]}" ;;
    esac
    return 0
  fi
  if ! fetch_releases; then
    warn "GitHub 版本列表读取失败，可手动输入 tag"
    read_choice chosen "请输入 tag（如 v0.7.1-beta.2）"
    printf -v "$__out" '%s' "$chosen"
    return 0
  fi

  local i cur_tag pre
  case "$mode" in
    stable)
      for i in "${!REL_TAGS[@]}"; do
        if [[ "${REL_PRE[$i]}" == "0" && "${REL_TAGS[$i]}" != *-* ]]; then
          printf -v "$__out" '%s' "${REL_TAGS[$i]}"
          return 0
        fi
      done
      warn "没有正式版，退化到最新发布"
      printf -v "$__out" '%s' "${REL_TAGS[0]}"
      return 0
      ;;
    prerelease)
      for i in "${!REL_TAGS[@]}"; do
        if [[ "${REL_PRE[$i]}" == "1" || "${REL_TAGS[$i]}" == *-* ]]; then
          printf -v "$__out" '%s' "${REL_TAGS[$i]}"
          return 0
        fi
      done
      warn "没有 beta/rc 版，退化到最新正式版"
      printf -v "$__out" '%s' "${REL_TAGS[0]}"
      return 0
      ;;
    any)
      printf -v "$__out" '%s' "${REL_TAGS[0]}"
      return 0
      ;;
  esac

  ui_title "选择版本（最近 ${#REL_TAGS[@]} 个）"
  for i in "${!REL_TAGS[@]}"; do
    cur_tag="${REL_TAGS[$i]}"; pre="${REL_PRE[$i]}"
    if [[ "$pre" == "1" || "$cur_tag" == *-* ]]; then
      ui_item "$((i + 1))" "${cur_tag} ${C_YELLOW}(预发布)${C_RESET}"
    else
      ui_item "$((i + 1))" "${cur_tag}"
    fi
  done
  ui_item m "手动输入 tag"
  ui_item 0 "上一步 / 取消"
  ui_line
  (( wizard )) && nav_hint
  local allowed="m M" i
  for i in "${!REL_TAGS[@]}"; do allowed="$allowed $((i + 1))"; done
  read_choice_strict chosen "请选择 [1-${#REL_TAGS[@]},m]" "$allowed"
  if [[ "$chosen" == "0" ]]; then
    (( wizard )) && return "$NAV_BACK"
    return "$NAV_CANCEL"
  elif [[ "$chosen" == "q" || "$chosen" == "Q" ]]; then
    return "$NAV_CANCEL"
  elif [[ "$chosen" == "m" || "$chosen" == "M" ]]; then
    read_choice chosen "请输入 tag"
  elif [[ "$chosen" =~ ^[0-9]+$ ]] && (( chosen >= 1 && chosen <= ${#REL_TAGS[@]} )); then
    chosen="${REL_TAGS[$((chosen - 1))]}"
  else
    warn "无效选择，使用最新版本"
    chosen="${REL_TAGS[0]}"
  fi
  printf -v "$__out" '%s' "$chosen"
}

# ---------------------------------------------------------------------------
# 下载 / 验签 / 解包
# ---------------------------------------------------------------------------
PKG_FILE=""
PKG_FORMAT=""
PKG_UNSIGNED=0

json_string() {
  local key="$1" file="$2"
  grep -o "\"${key}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$file" 2>/dev/null \
    | head -1 \
    | sed 's/.*:[[:space:]]*"\([^"]*\)"$/\1/'
}

sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" 2>/dev/null | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r "$1" 2>/dev/null | awk '{print $1}'
  else
    return 1
  fi
}

verify_signature() {
  local pkg="$1" sig="$2" actual="" key_id="" sig_b64="" claimed="" pub="" digest_bin="" sig_bin=""

  if [[ ! -s "$sig" ]]; then
    if (( ALLOW_UNSIGNED == 1 || CLI_ALLOW_UNSIGNED == 1 )); then
      warn "未找到签名文件，按用户确认继续（来源风险自担）"
      PKG_UNSIGNED=1
      return 0
    fi
    error "未找到 .sig 签名文件，拒绝安装（如需强行继续请显式允许）"
    return 1
  fi

  key_id="$(json_string keyId "$sig")"
  sig_b64="$(json_string signature "$sig")"
  claimed="$(json_string sha256 "$sig")"
  if [[ -z "$sig_b64" ]]; then
    error ".sig 内容不完整"
    return 1
  fi
  if [[ -n "$key_id" && "$key_id" != "$SIGN_KEY_ID" ]]; then
    error "签名 keyId 不认识: $key_id（期望 $SIGN_KEY_ID）"
    return 1
  fi

  actual="$(sha256_hex "$pkg")" || { error "无法计算 sha256"; return 1; }
  if [[ -n "$claimed" && "$claimed" != "$actual" ]]; then
    error "sha256 不匹配：包体可能被篡改"
    return 1
  fi

  pub="$WORK_TMP/public.pem"
  printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$SIGN_PUB_B64" > "$pub"

  if command -v openssl >/dev/null 2>&1; then
    digest_bin="$WORK_TMP/digest.bin"
    sig_bin="$WORK_TMP/signature.bin"
    openssl dgst -sha256 -binary -out "$digest_bin" "$pkg" 2>/dev/null || {
      error "openssl 计算摘要失败"; return 1;
    }
    printf '%s' "$sig_b64" | base64 -d > "$sig_bin" 2>/dev/null || {
      error "base64 解码签名失败"; return 1;
    }
    if openssl pkeyutl -verify -pubin -inkey "$pub" -sigfile "$sig_bin" -rawin -in "$digest_bin" >/dev/null 2>&1; then
      ok "Ed25519 验签通过"
      return 0
    fi
    error "Ed25519 验签失败"
    return 1
  fi

  if command -v node >/dev/null 2>&1; then
    if node - "$actual" "$sig_b64" <<'NODE' >/dev/null 2>&1
const c = require('crypto');
const hex = process.argv[2];
const sig = process.argv[3];
const pub = 'MCowBQYDK2VwAyEAi8HqXWglxnFU9wRglCCd468qC9gFbNEK9juVix+4sK8=';
try {
  const key = c.createPublicKey({ key: '-----BEGIN PUBLIC KEY-----\n' + pub + '\n-----END PUBLIC KEY-----', format: 'pem' });
  process.exit(c.verify(null, Buffer.from(hex, 'hex'), key, Buffer.from(sig, 'base64')) ? 0 : 1);
} catch (e) { process.exit(1); }
NODE
    then
      ok "Ed25519 验签通过（Node 校验）"
      return 0
    fi
    error "Ed25519 验签失败"
    return 1
  fi

  warn "本机没有 openssl / node，无法离线验签"
  if confirm_risk "仍然继续安装吗？" "N"; then
    PKG_UNSIGNED=1
    return 0
  fi
  return 1
}

prepare_package() {
  local edition="$1" tag="$2" asset="" url="" sig_url="" ext="" fallback=0
  local sig_file="$WORK_TMP/package.sig"
  PKG_UNSIGNED=0

  if [[ "$edition" == "source" ]]; then
    asset="kakake-${tag}-source.tar.gz"
    ext="tar.gz"
  else
    asset="kakake-linux-x64.zip"
    ext="zip"
  fi

  PKG_FILE="$WORK_TMP/package.$ext"
  PKG_FORMAT="$ext"

  # 仓库 HEAD：直接取默认分支的源码归档，不走 Release，也没有签名。
  if (( WANT_REPO_HEAD )); then
    url="$(prefix_url "https://github.com/${GH_REPO}/archive/refs/heads/${REPO_BRANCH}.tar.gz")"
    progress_bar 10 "准备下载"
    http_download "$url" "$PKG_FILE" "下载仓库 ${REPO_BRANCH} 最新代码" || return 1
    : > "$sig_file"
    progress_bar 40 "仓库归档下载完成"
    progress_bar 50 "仓库归档无签名"
    verify_signature "$PKG_FILE" "$sig_file" || return 1
    progress_bar 58 "无签名归档已确认"
    return 0
  fi

  url="$(prefixed_release_url "$tag" "$asset")"
  sig_url="${url}.sig"

  progress_bar 10 "准备下载"
  if ! http_download "$url" "$PKG_FILE" "下载 ${tag} ${edition} 包"; then
    if [[ "$edition" == "source" ]]; then
      warn "Release 源码资产不存在，尝试 GitHub tag 归档（可能无签名）"
      url="$(prefix_url "https://github.com/${GH_REPO}/archive/refs/tags/${tag}.tar.gz")"
      fallback=1
      http_download "$url" "$PKG_FILE" "下载源码归档" || return 1
    else
      return 1
    fi
  fi

  progress_bar 40 "包体下载完成"
  if (( fallback == 0 )); then
    if ! http_download "$sig_url" "$sig_file" "下载签名"; then
      warn "签名下载失败，包体保留待确认"
      : > "$sig_file"
    fi
  else
    : > "$sig_file"
  fi
  progress_bar 50 "签名就绪"

  verify_signature "$PKG_FILE" "$sig_file" || return 1
  progress_bar 58 "验签通过"
}

find_payload_root() {
  local dir="$1" candidate=""
  if [[ -f "$dir/package.json" ]]; then
    printf '%s' "$dir"
    return 0
  fi
  candidate="$(find "$dir" -maxdepth 3 -name package.json -print -quit 2>/dev/null || true)"
  if [[ -n "$candidate" ]]; then
    printf '%s' "$(dirname "$candidate")"
    return 0
  fi
  return 1
}

extract_package() {
  local pkg="$1" format="$2" out="$WORK_TMP/extract"
  rm -rf "$out" 2>/dev/null || true
  mkdir -p "$out"
  # 注意：本函数的 stdout 只输出 payload 路径（调用方用命令替换捕获）。
  # 所有进度/动画必须走 stderr，否则会把提示文字混进路径，导致“应用文件已更新”但目录空。
  progress_bar 66 "解压中" >&2
  spinner_start "正在解压..." >&2
  local rc=0
  if [[ "$format" == "tar.gz" ]]; then
    tar -xzf "$pkg" -C "$out" 2>/dev/null || rc=1
  else
    if command -v unzip >/dev/null 2>&1; then
      unzip -q -o "$pkg" -d "$out" 2>/dev/null || rc=1
    elif command -v python3 >/dev/null 2>&1; then
      python3 -m zipfile -e "$pkg" "$out" 2>/dev/null || rc=1
    else
      rc=1
    fi
  fi
  spinner_stop >&2
  (( rc == 0 )) || { error "解压失败"; return 1; }
  progress_bar 74 "解压完成" >&2
  find_payload_root "$out"
}

# ---------------------------------------------------------------------------
# 用户数据保护 / 应用
# ---------------------------------------------------------------------------
declare -a PROTECTED_DIRS=(data log plugins plugins_two config)
PRESERVE_DIR=""

backup_user_data() {
  PRESERVE_DIR="$WORK_TMP/preserve"
  rm -rf "$PRESERVE_DIR" 2>/dev/null || true
  mkdir -p "$PRESERVE_DIR"
  local d
  for d in "${PROTECTED_DIRS[@]}"; do
    if [[ -e "$KAKAKE_HOME/$d" ]]; then
      if ! cp -a "$KAKAKE_HOME/$d" "$PRESERVE_DIR/$d" 2>/dev/null; then
        error "暂存 $d 失败，已中止：原目录未做任何改动"
        return 1
      fi
    fi
  done
  ok "已暂存用户数据（data / log / plugins / plugins_two / config）"
  return 0
}

restore_user_data() {
  local d
  for d in "${PROTECTED_DIRS[@]}"; do
    [[ -e "$PRESERVE_DIR/$d" ]] || continue
    # 注意：cp -a 源目录 目标目录 在目标已存在时会生成 目标/源目录名，
    # 即 data/data。apply_package 本就跳过这些目录，所以只有在目标意外
    # 消失时才回填，且绝不覆盖现存目录。
    if [[ -e "$KAKAKE_HOME/$d" ]]; then
      continue
    fi
    mkdir -p "$KAKAKE_HOME" 2>/dev/null || true
    if ! cp -a "$PRESERVE_DIR/$d" "$KAKAKE_HOME/$d" 2>/dev/null; then
      warn "回填 $d 失败，请检查 $KAKAKE_HOME/$d"
    fi
  done
  # kakake.sh 自身不随应用包覆盖，脚本自更新单独管理
  if [[ -f "$SELF_PATH" && "$SELF_PATH" == "$KAKAKE_HOME/kakake.sh" ]]; then
    :
  fi
  return 0
}

# 跨目录安装时，把老版 MK 脚本（~/kakake）或旧专属脚本（/opt/kakake）
# 的用户数据搬到新目录。目标目录已有的同名数据优先保留，绝不覆盖、不删除。
migrate_existing_data() {
  local target="$1" src d has
  local -a candidates=("/opt/kakake" "${LEGACY_KAKAKE_HOME}" "/root/kakake")
  for src in "${candidates[@]}"; do
    [[ -d "$src" && "$src" != "$target" ]] || continue
    has=0
    for d in "${PROTECTED_DIRS[@]}"; do
      [[ -e "$src/$d" ]] && { has=1; break; }
    done
    (( has )) || continue
    info "检测到旧安装目录 $src，正在迁移用户数据到 $target"
    mkdir -p "$target" 2>/dev/null || true
    for d in "${PROTECTED_DIRS[@]}"; do
      [[ -e "$src/$d" ]] || continue
      if [[ -e "$target/$d" ]]; then
        info "$d 已存在于目标目录，保留目标版本"
        continue
      fi
      if cp -a "$src/$d" "$target/$d" 2>/dev/null; then
        ok "已迁移 $d（旧目录原数据保留）"
      else
        warn "迁移 $d 失败，旧数据仍在 $src/$d"
      fi
    done
  done
  return 0
}

fix_perms() {
  [[ -f "$KAKAKE_HOME/start.sh" ]] && chmod +x "$KAKAKE_HOME/start.sh" 2>/dev/null || true
  [[ -f "$KAKAKE_HOME/启动.sh" ]] && chmod +x "$KAKAKE_HOME/启动.sh" 2>/dev/null || true
  [[ -f "$KAKAKE_HOME/runtime/bin/node" ]] && chmod +x "$KAKAKE_HOME/runtime/bin/node" 2>/dev/null || true
  [[ -f "$KAKAKE_HOME/mk" ]] && chmod +x "$KAKAKE_HOME/mk" 2>/dev/null || true
  if [[ -d "$KAKAKE_HOME/scripts" ]]; then
    chmod +x "$KAKAKE_HOME/scripts/"*.mjs 2>/dev/null || true
  fi
}

apply_package() {
  local edition="$1" payload="$2"
  local stop_was_running=0
  if [[ ! -d "$payload" || ! -f "$payload/package.json" ]]; then
    error "解压内容无效：$payload 不是应用根目录"
    return 1
  fi
  if service_is_running; then
    stop_was_running=1
    service_stop >/dev/null 2>&1 || true
  fi

  backup_user_data || return 1
  mkdir -p "$KAKAKE_HOME"

  local ent name src dest
  for ent in "$payload"/* "$payload"/.[!.]*; do
    [[ -e "$ent" ]] || continue
    name="$(basename "$ent")"
    case "$name" in
      data|log|plugins|plugins_two|config|kakake.sh|kakake-sign.key|kakake-sign.key.txt) continue ;;
    esac
    src="$ent"
    dest="$KAKAKE_HOME/$name"
    rm -rf "$dest" 2>/dev/null || true
    cp -a "$src" "$dest" 2>/dev/null || { error "写入失败: $dest"; restore_user_data; return 1; }
  done

  restore_user_data
  fix_perms
  CURRENT_EDITION="$edition"
  printf '%s' "$edition" > "$KAKAKE_HOME/.kakake-edition"

  if (( stop_was_running == 1 )); then
    service_start >/dev/null 2>&1 || warn "应用已替换，但服务重启失败，请手动执行 --start"
  fi
  progress_bar 86 "应用文件写入"
  ok "应用文件已更新（版本数据保留）"
}

# ---------------------------------------------------------------------------
# Node 保障（源码版）
# ---------------------------------------------------------------------------
node_bin_path() {
  local -a candidates=(
    "$NODE_HOME/bin/node"
    "$KAKAKE_HOME/.kakake-node/bin/node"
    "/usr/local/lib/mk-tools/nodejs/bin/node"
    "/usr/lib/mk-tools/nodejs/bin/node"
    "${HOME:-/root}/.local/lib/mk-tools/nodejs/bin/node"
    "${HOME:-/root}/mk-tools/nodejs/bin/node"
  )
  [[ -n "${PREFIX:-}" ]] && candidates+=("${PREFIX}/lib/mk-tools/nodejs/bin/node")
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  local c
  for c in "${candidates[@]}"; do
    if [[ -x "$c" ]]; then
      printf '%s' "$c"
      return 0
    fi
  done
  printf ''
}

# 老版本把私有 Node 塞在应用目录的 .kakake-node，新版本统一放 NODE_HOME。
migrate_legacy_node() {
  local legacy
  [[ -x "$NODE_HOME/bin/node" ]] && return 0
  for legacy in "$KAKAKE_HOME/.kakake-node" "${LEGACY_KAKAKE_HOME}/.kakake-node" "/opt/kakake/.kakake-node"; do
    [[ -x "$legacy/bin/node" && "$legacy" != "$NODE_HOME" ]] || continue
    mkdir -p "$(dirname "$NODE_HOME")" 2>/dev/null || true
    if mv "$legacy" "$NODE_HOME" 2>/dev/null; then
      ok "私有 Node 已从 $legacy 迁移到 $NODE_HOME"
    else
      warn "私有 Node 迁移失败，仍留在 $legacy"
    fi
    return 0
  done
  return 0
}

# 安装源码版前先探测（含 mk 私有 Node）：有 Node 20+ 只建议、不询问；
# 只有完全找不到 Node 20+ 时才问是否装私有 24。
node_permission() {
  local wizard="${1:-0}" node rc
  node="$(node_bin_path)"
  if node_supported "$node"; then
    ok "Node 已就绪: $("$node" -v 2>/dev/null)（$node）"
    info "建议版本 Node ${NODE_VERSION}；当前运行时可用，不询问安装"
    return "$NAV_OK"
  fi
  warn "未检测到 Node 20+（系统 PATH 与 mk 私有 Node 都查过了）"
  step_yes_no "是否安装私有 Node ${NODE_VERSION}？" "Y"; rc=$?
  case "$rc" in
    "$NAV_OK") info "已同意安装，稍后由后台安装任务完成"; return "$NAV_OK" ;;
    "$NAV_BACK") (( wizard )) && return "$NAV_BACK"; return "$NAV_CANCEL" ;;
    "$NAV_CANCEL") return "$NAV_CANCEL" ;;
    *) error "用户拒绝安装 Node，退出安装任务"; return "$NAV_CANCEL" ;;
  esac
}

unsigned_permission() {
  local wizard="${1:-0}" ans=""
  if (( AUTO_YES == 1 )); then
    BG_UNSIGNED=1
    return "$NAV_OK"
  fi
  local reason="当前 Release 没有源码包签名，继续吗？"
  (( WANT_REPO_HEAD )) && reason="仓库 ${REPO_BRANCH} 分支归档没有签名，继续吗？"
  printf '%s%s [y/N]: ' "$C_YELLOW" "$reason" "$C_RESET"
  IFS= read -r ans || ans=""
  case "$ans" in
    0) (( wizard )) && return "$NAV_BACK"; return "$NAV_CANCEL" ;;
    q|Q) return "$NAV_CANCEL" ;;
    y|Y|yes|YES|Yes) BG_UNSIGNED=1; return "$NAV_OK" ;;
    *) return "$NAV_CANCEL" ;;
  esac
}

node_supported() {
  local bin="$1" major=""
  [[ -n "$bin" ]] || return 1
  major="$("$bin" -p "process.versions.node.split('.')[0]" 2>/dev/null || printf '0')"
  [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 20 ))
}

ensure_node() {
  local node node_arch=""
  node="$(node_bin_path)"
  if (( ! FORCE_NODE_INSTALL )) && node_supported "$node"; then
    ok "Node 已就绪: $("$node" -v 2>/dev/null)"
    return 0
  fi

  if (( IS_TERMUX == 1 )); then
    if command -v pkg >/dev/null 2>&1; then
      info "Termux 安装 nodejs-lts..."
      pkg install -y nodejs-lts >/dev/null 2>&1 || { error "pkg 安装 Node 失败"; return 1; }
      return 0
    fi
    error "Termux 未找到 pkg 与 Node"
    return 1
  fi

  case "$ARCH_TOKEN" in
    x64) node_arch="x64" ;;
    arm64) node_arch="arm64" ;;
    *) error "无适配 Node 官方包的架构: $ARCH_TOKEN"; return 1 ;;
  esac

  local tarball="node-v${NODE_VERSION}-linux-${node_arch}.tar.gz"
  local dest="$NODE_HOME"
  local tmp="$WORK_TMP/$tarball"
  local base url ok_dl=0 b

  for b in \
    "https://npmmirror.com/mirrors/node/v${NODE_VERSION}/" \
    "https://mirrors.cloud.tencent.com/nodejs-release/v${NODE_VERSION}/" \
    "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/v${NODE_VERSION}/" \
    "https://nodejs.org/dist/v${NODE_VERSION}/"; do
    url="${b}${tarball}"
    if http_download "$url" "$tmp" "下载 Node ${NODE_VERSION}"; then ok_dl=1; break; fi
  done
  (( ok_dl == 1 )) || { error "Node 下载失败"; return 1; }

  rm -rf "$dest" 2>/dev/null || true
  mkdir -p "$dest"
  tar -xzf "$tmp" -C "$dest" --strip-components=1 2>/dev/null || {
    error "Node 解压失败"; return 1;
  }
  chmod +x "$dest/bin/node" 2>/dev/null || true
  ok "Node 已安装到 $dest/bin/node"
}

# ---------------------------------------------------------------------------
# 端口 / 监听地址（与服务端 core/listen-address.ts 规则对齐）
# ---------------------------------------------------------------------------
valid_port() {
  local p="${1:-}"
  [[ "$p" =~ ^[0-9]+$ ]] || return 1
  (( 10#$p >= 1024 && 10#$p <= 65535 )) || return 1
  case " $(printf '%s ' 1080 1433 1521 1723 2049 2375 3128 3306 3389 5432 5900 5984 6379 6443 8080 8081 8443 8880 8888 9000 9090 9200 9300 11211 27017 27018 1111 1234 2222 3333 4444 5555 6666 7777 9999 12345 54321) " in
    *" $((10#$p)) "*) return 1 ;;
  esac
  return 0
}

valid_host() {
  local h="${1:-}"
  [[ -n "$h" && ${#h} -le 253 ]] || return 1
  # 纯数字点分但非法 IPv4（如 123、999.999.999.999）直接拒绝
  if [[ "$h" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then
    [[ "$h" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
    local -a parts=()
    local o
    IFS='.' read -r -a parts <<< "$h"
    for o in "${parts[@]}"; do
      (( 10#$o <= 255 )) || return 1
    done
    return 0
  fi
  if [[ "$h" == *:* ]]; then
    [[ "$h" =~ ^[0-9a-fA-F:]+$ ]] || return 1
    return 0
  fi
  [[ "$h" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$ ]]
}

configure_network() {
  local wizard="${1:-0}" rc p h
  if (( AUTO_YES == 1 )); then
    BG_PORT="${BG_PORT:-8787}"
    BG_HOST="${BG_HOST:-0.0.0.0}"
    return "$NAV_OK"
  fi
  step_yes_no "是否修改控制台端口 / 监听地址？" "N"; rc=$?
  case "$rc" in
    "$NAV_BACK") (( wizard )) && return "$NAV_BACK"; return "$NAV_CANCEL" ;;
    "$NAV_CANCEL") return "$NAV_CANCEL" ;;
    "$NAV_NO")
      BG_PORT=8787
      BG_HOST="0.0.0.0"
      info "使用默认：端口 8787，监听 0.0.0.0"
      return "$NAV_OK"
      ;;
  esac
  read_choice p "控制台端口（回车保持 ${BG_PORT}，非法则 8787）"
  if [[ "$p" == "0" ]]; then (( wizard )) && return "$NAV_BACK"; return "$NAV_CANCEL"; fi
  [[ "$p" == "q" || "$p" == "Q" ]] && return "$NAV_CANCEL"
  [[ -z "$p" ]] && p="$BG_PORT"
  valid_port "$p" || { warn "端口无效，使用 8787"; p=8787; }
  read_choice h "监听地址（回车保持 ${BG_HOST}，非法则 0.0.0.0）"
  if [[ "$h" == "0" ]]; then (( wizard )) && return "$NAV_BACK"; return "$NAV_CANCEL"; fi
  [[ "$h" == "q" || "$h" == "Q" ]] && return "$NAV_CANCEL"
  [[ -z "$h" ]] && h="$BG_HOST"
  valid_host "$h" || { warn "监听地址无效，使用 0.0.0.0"; h="0.0.0.0"; }
  BG_PORT="$((10#$p))"
  BG_HOST="$h"
  ok "已设置：端口 $BG_PORT，监听 $BG_HOST"
  return "$NAV_OK"
}

write_network_config() {
  local f="$KAKAKE_HOME/data/config.json"
  mkdir -p "$(dirname "$f")" 2>/dev/null || true
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$f" "$BG_PORT" "$BG_HOST" <<'PY' >/dev/null 2>&1
import json, sys
path, port, host = sys.argv[1], int(sys.argv[2]), sys.argv[3]
try:
    with open(path, encoding='utf-8') as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        data = {}
except Exception:
    data = {}
data['port'] = port
data['host'] = host
with open(path, 'w', encoding='utf-8') as fh:
    json.dump(data, fh, ensure_ascii=False, indent=2)
    fh.write('\n')
PY
    return $?
  fi
  if command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("fs");const [p,port,host]=process.argv.slice(1);let d={};try{d=JSON.parse(fs.readFileSync(p,"utf8"))||{}}catch(e){};d.port=Number(port);d.host=host;fs.writeFileSync(p,JSON.stringify(d,null,2)+"\n")' "$f" "$BG_PORT" "$BG_HOST" >/dev/null 2>&1
    return $?
  fi
  warn "无 python3/node，仅写入最小配置（可能覆盖原 config.json）"
  printf '{\n  "host": "%s",\n  "port": %s\n}\n' "$BG_HOST" "$BG_PORT" > "$f"
}

install_script_and_command() {
  local target="$KAKAKE_HOME/kakake.sh" wrapper=""
  mkdir -p "$KAKAKE_HOME" 2>/dev/null || true
  if [[ -f "$SELF_PATH" && "$SELF_PATH" != "$target" ]]; then
    install -m 755 "$SELF_PATH" "$target" 2>/dev/null || {
      cp -a "$SELF_PATH" "$target" 2>/dev/null || warn "复制脚本到 $target 失败"
    }
  fi
  if [[ ! -f "$target" ]]; then
    error "找不到脚本 $target，未创建 kakake 命令"
    return 1
  fi
  chmod +x "$target" 2>/dev/null || true

  if [[ $EUID -eq 0 && -d /usr/local/bin ]]; then
    wrapper="/usr/local/bin/kakake"
  else
    mkdir -p "${HOME:-/root}/.local/bin" 2>/dev/null || true
    wrapper="${HOME:-/root}/.local/bin/kakake"
  fi
  local kh_q nh_q
  printf -v kh_q '%q' "$KAKAKE_HOME"
  printf -v nh_q '%q' "$NODE_HOME"
  cat > "$wrapper" <<EOF || { error "无法写入 $wrapper"; return 1; }
#!/bin/bash
export KAKAKE_HOME=${kh_q}
export KAKAKE_NODE_HOME=${nh_q}
exec /bin/bash "$target" "\$@"
EOF
  chmod +x "$wrapper" 2>/dev/null || { error "无法设置 $wrapper 可执行权限"; return 1; }
  ok "kakake 命令已就绪"
}

run_bootstrap_dry() {
  local node
  node="$(node_bin_path)"
  if ! node_supported "$node"; then
    warn "未找到可用 Node，跳过依赖/构建检查"
    return 0
  fi
  spinner_start "正在安装依赖并构建 Web / 服务端..."
  local rc=0
  (
    cd "$KAKAKE_HOME" || exit 1
    export PATH="$(dirname "$node"):$PATH"
    KAKAKE_BOOTSTRAP_DRY_RUN=1 "$node" scripts/bootstrap.mjs
  ) >"$WORK_TMP/bootstrap.log" 2>&1 || rc=1
  spinner_stop
  if (( rc == 0 )); then
    progress_bar 100 "依赖与构建完成"
    ok "依赖与构建检查通过"
  else
    warn "依赖/构建检查未通过，请查看日志或手动运行 start.sh"
    tail -20 "$WORK_TMP/bootstrap.log" 2>/dev/null || true
  fi
}

# ---------------------------------------------------------------------------
# 服务管理
# ---------------------------------------------------------------------------
readonly UNIT_FILE="/etc/systemd/system/kakake.service"

# kill -0 对僵尸进程也会返回成功，必须排除 Z 状态，否则“启动成功但马上退出”会被误判为运行中。
pid_is_alive() {
  local pid="$1" stat=""
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  stat="$(ps -p "$pid" -o stat= 2>/dev/null || true)"
  [[ -z "$stat" || "$stat" != Z* ]]
}

service_is_running() {
  if command -v systemctl >/dev/null 2>&1 && [[ -f "$UNIT_FILE" ]]; then
    systemctl is-active --quiet kakake.service 2>/dev/null && return 0
    return 1
  fi
  local pid_file="$KAKAKE_HOME/log/kakake.pid"
  [[ -f "$pid_file" ]] || return 1
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  pid_is_alive "$pid"
}

service_install_unit() {
  if (( IS_TERMUX == 1 )) || ! command -v systemctl >/dev/null 2>&1; then
    info "当前环境不创建 systemd 单元"
    return 0
  fi
  if [[ $EUID -ne 0 ]]; then
    warn "非 root 跳过 systemd 单元创建"
    return 0
  fi
  local entry node_bin node_path
  entry="$(entry_script)"
  node_bin="$(node_bin_path)"
  node_path="$(dirname "${node_bin:-/usr/bin/node}")"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Kakake - multi-platform bot plugin framework
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=${KAKAKE_HOME}
Environment=HOME=${HOME:-/root}
Environment=PATH=${node_path}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=KAKAKE_MANAGED_RELAUNCH=1
StandardInput=null
ExecStart=/bin/bash ${entry}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload 2>/dev/null || true
  systemctl enable kakake.service >/dev/null 2>&1 || true
  ok "systemd 服务已创建并设为开机自启"
}

service_start() {
  detect_edition >/dev/null
  local entry pid_file pid i
  entry="$(entry_script)"
  [[ -f "$entry" ]] || { error "未找到启动脚本: $entry"; return 1; }
  if command -v systemctl >/dev/null 2>&1 && [[ -f "$UNIT_FILE" ]]; then
    systemctl start kakake.service 2>/dev/null || { error "systemctl 启动失败"; return 1; }
    # systemctl start 成功不等于服务真的活着，必须回查 is-active。
    for (( i = 0; i < 8; i++ )); do
      systemctl is-active --quiet kakake.service 2>/dev/null && {
        ok "服务已启动"
        return 0
      }
      sleep 1
    done
    error "服务启动后未保持运行，最近日志："
    journalctl -u kakake.service -n 20 --no-pager 2>/dev/null | sed 's/^/  /' >&2 || true
    systemctl status kakake.service --no-pager -l 2>/dev/null | head -20 >&2 || true
    return 1
  fi
  mkdir -p "$KAKAKE_HOME/log" 2>/dev/null || true
  pid_file="$KAKAKE_HOME/log/kakake.pid"
  # setsid + nohup + 关闭 stdin：脱离 SSH 会话与安装脚本，关闭终端也继续跑。
  if command -v setsid >/dev/null 2>&1; then
    setsid nohup bash "$entry" </dev/null >> "$KAKAKE_HOME/log/termux.out" 2>&1 &
  else
    nohup bash "$entry" </dev/null >> "$KAKAKE_HOME/log/termux.out" 2>&1 &
  fi
  pid="$!"
  printf '%s\n' "$pid" > "$pid_file"
  disown 2>/dev/null || true
  for (( i = 0; i < 5; i++ )); do
    pid_is_alive "$pid" && {
      ok "已后台启动（PID $pid）"
      return 0
    }
    sleep 1
  done
  error "后台进程启动后立即退出，最近日志："
  tail -20 "$KAKAKE_HOME/log/termux.out" 2>/dev/null | sed 's/^/  /' >&2 || true
  return 1
}

service_stop() {
  if command -v systemctl >/dev/null 2>&1 && [[ -f "$UNIT_FILE" ]]; then
    systemctl stop kakake.service 2>/dev/null || true
    ok "服务已停止"
    return 0
  fi
  local pid_file="$KAKAKE_HOME/log/kakake.pid" pid=""
  [[ -f "$pid_file" ]] || { info "未记录运行进程"; return 0; }
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if pid_is_alive "$pid"; then
    kill "$pid" 2>/dev/null || true
    rm -f "$pid_file"
    ok "已停止 PID $pid"
  else
    rm -f "$pid_file"
    info "进程不存在，已清理 PID 文件"
  fi
}

service_restart() {
  service_stop >/dev/null 2>&1 || true
  service_start
}

# ---------------------------------------------------------------------------
# 开机自启：只管理咔咔珂本身，不碰 mk / NapCat 的自启。
# Linux 用 kakake.service；Termux 用独立的 boot 脚本，避免覆盖 mk 的文件。
# ---------------------------------------------------------------------------
AUTOSTART_UNIT="kakake.service"
AUTOSTART_BOOT_FILE="30-kakake.sh"

termux_boot_script_path() {
  printf '%s/.termux/boot/%s' "${HOME:-/root}" "$AUTOSTART_BOOT_FILE"
}

autostart_enabled() {
  if (( IS_TERMUX == 1 )); then
    [[ -f "$(termux_boot_script_path)" ]]
    return $?
  fi
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl is-enabled --quiet "$AUTOSTART_UNIT" 2>/dev/null
}

autostart_unit_failed() {
  (( IS_TERMUX == 1 )) && return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  [[ "$(systemctl show "$AUTOSTART_UNIT" -p ActiveState --value 2>/dev/null)" == "failed" ]]
}

autostart_status_text() {
  detect_edition >/dev/null
  if [[ "$CURRENT_EDITION" == "unknown" ]]; then
    printf '%s' "${C_DIM}未安装${C_RESET}"
  elif ! autostart_enabled; then
    printf '%s' "${C_DIM}未开启${C_RESET}"
  elif service_is_running; then
    printf '%s' "${C_GREEN}运行中${C_RESET}"
  elif autostart_unit_failed; then
    printf '%s' "${C_RED}启动失败${C_RESET}"
  else
    printf '%s' "${C_YELLOW}未运行${C_RESET}"
  fi
}

autostart_enable_systemd() {
  if [[ $EUID -ne 0 ]]; then
    error "开启开机自启需要 root，请用 sudo 运行"
    return 1
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    error "当前系统没有 systemd，无法设置开机自启"
    return 1
  fi
  detect_edition >/dev/null
  if [[ "$CURRENT_EDITION" == "unknown" ]]; then
    error "咔咔珂还没装，请先安装"
    return 1
  fi
  if systemctl is-enabled --quiet mk-kakake.service 2>/dev/null; then
    warn "mk 的咔咔珂自启（mk-kakake.service）也在启用，可能重复拉起，建议在 mk 菜单关闭其中一个"
  fi

  local entry node_bin node_path log_dir port=""
  entry="$(entry_script)"
  [[ -f "$entry" ]] || { error "未找到启动脚本: $entry"; return 1; }
  node_bin="$(node_bin_path)"
  node_path="$(dirname "${node_bin:-/usr/bin/node}")"
  log_dir="$KAKAKE_HOME/log"
  mkdir -p "$log_dir" 2>/dev/null || true

  progress_bar 30 "写入开机自启"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Kakake - multi-platform bot plugin framework
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=${KAKAKE_HOME}
Environment=HOME=${HOME:-/root}
Environment=PATH=${node_path}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=KAKAKE_MANAGED_RELAUNCH=1
StandardInput=null
ExecStart=/bin/bash ${entry}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload 2>/dev/null || true
  systemctl enable "$AUTOSTART_UNIT" >/dev/null 2>&1 || { error "systemctl enable 失败"; return 1; }
  systemctl reset-failed "$AUTOSTART_UNIT" >/dev/null 2>&1 || true
  systemctl restart "$AUTOSTART_UNIT" >/dev/null 2>&1 || {
    warn "自启已写入，但立即启动失败；日志: journalctl -u ${AUTOSTART_UNIT} -n 20 --no-pager"
    return 1
  }
  progress_bar 100 "开机自启已开启"
  if systemctl is-active --quiet "$AUTOSTART_UNIT" 2>/dev/null; then
    port="$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' "$KAKAKE_HOME/data/config.json" 2>/dev/null | head -1 | grep -o '[0-9]*' || true)"
    ok "开机自启已开启，服务运行中"
    info "控制台: http://127.0.0.1:${port:-8787}"
  else
    warn "开机自启已开启，服务正在拉起；日志: journalctl -u ${AUTOSTART_UNIT} -n 20 --no-pager"
  fi
}

autostart_enable_termux() {
  detect_edition >/dev/null
  if [[ "$CURRENT_EDITION" == "unknown" ]]; then
    error "咔咔珂还没装，请先安装"
    return 1
  fi
  local entry node_bin node_path boot_script shell_path
  entry="$(entry_script)"
  [[ -f "$entry" ]] || { error "未找到启动脚本: $entry"; return 1; }
  node_bin="$(node_bin_path)"
  if ! node_supported "$node_bin"; then
    error "未找到 Node 20+，无法设置开机自启"
    return 1
  fi
  node_path="$(dirname "$node_bin")"
  shell_path="${TERMUX_PREFIX:-${PREFIX:-/data/data/com.termux/files/usr}}/bin/sh"
  boot_script="$(termux_boot_script_path)"
  mkdir -p "$(dirname "$boot_script")" "$KAKAKE_HOME/log" 2>/dev/null || true

  progress_bar 30 "写入 Termux 自启"
  cat > "$boot_script" <<EOF
#!${shell_path}
# 由 kakake.sh v${SCRIPT_VERSION} 生成：咔咔珂开机自启（Termux:Boot）
# 删除本文件即可关闭，或在 kakake 菜单「开机自启」里关闭
termux-wake-lock 2>/dev/null || true
export PATH="${node_path}:${shell_path%/*}:\$PATH"
export HOME="${HOME:-/root}"
export KAKAKE_MANAGED_RELAUNCH=1
mkdir -p "${KAKAKE_HOME}/log"
cd "${KAKAKE_HOME}" || exit 1
if command -v setsid >/dev/null 2>&1; then
  setsid nohup bash "${entry}" </dev/null >> "${KAKAKE_HOME}/log/boot.log" 2>&1 &
else
  nohup bash "${entry}" </dev/null >> "${KAKAKE_HOME}/log/boot.log" 2>&1 &
fi
EOF
  chmod 700 "$boot_script" 2>/dev/null || true
  progress_bar 100 "开机自启已开启"
  ok "Termux 开机自启已写入: $boot_script"
  ui_line
  warn "还需要 Termux:Boot 应用已安装并手动打开过一次，且给 Termux / Termux:Boot 关闭电池优化，否则开机不会生效"
  if ! service_is_running && ask_yes_no "现在启动一次咔咔珂吗？" "Y"; then
    service_start
  fi
}

autostart_disable() {
  if (( IS_TERMUX == 1 )); then
    rm -f "$(termux_boot_script_path)" 2>/dev/null || true
    ok "Termux 开机自启已关闭"
    return 0
  fi
  if [[ $EUID -ne 0 ]]; then
    error "关闭开机自启需要 root，请用 sudo 运行"
    return 1
  fi
  command -v systemctl >/dev/null 2>&1 || { error "当前系统没有 systemd"; return 1; }
  systemctl stop "$AUTOSTART_UNIT" >/dev/null 2>&1 || true
  systemctl disable "$AUTOSTART_UNIT" >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE"
  systemctl daemon-reload >/dev/null 2>&1 || true
  ok "开机自启已关闭，当前服务也已停止"
}

autostart_toggle() {
  if autostart_enabled; then
    autostart_disable
  elif (( IS_TERMUX == 1 )); then
    autostart_enable_termux
  else
    autostart_enable_systemd
  fi
}

show_status() {
  detect_edition >/dev/null
  local version running port=""
  version="$(current_version)"
  if service_is_running; then running="${C_GREEN}运行中${C_RESET}"; else running="${C_YELLOW}未运行${C_RESET}"; fi
  if [[ -f "$KAKAKE_HOME/data/config.json" ]]; then
    port="$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' "$KAKAKE_HOME/data/config.json" 2>/dev/null | head -1 | grep -o '[0-9]*' || true)"
  fi
  ui_title "咔咔珂运行状态"
  ui_kv "安装目录" "$KAKAKE_HOME"
  ui_kv "版本形态" "$(edition_label "$CURRENT_EDITION")"
  ui_kv "当前版本" "$version"
  ui_kv "运行状态" "$running"
  ui_kv "控制台端口" "${port:-8787}"
  ui_kv "脚本版本" "$SCRIPT_VERSION"
  ui_line
}

# ---------------------------------------------------------------------------
# 安装 / 更新 / 卸载 / 自更新
# ---------------------------------------------------------------------------
choose_home() {
  local c="" legacy="${LEGACY_KAKAKE_HOME}" custom=""
  if (( AUTO_YES == 1 )); then
    [[ -n "$KAKAKE_HOME" ]] || KAKAKE_HOME="/opt/kakake"
    ok "安装目录: $KAKAKE_HOME（--yes，使用默认/环境变量）"
    return "$NAV_OK"
  fi
  ui_title "选择安装目录"
  ui_kv "默认" "/opt/kakake（推荐，系统级）"
  ui_item 1 "/opt/kakake（默认）"
  ui_item 2 "$legacy（兼容老版 MK 脚本用户）"
  ui_item 3 "自定义绝对路径"
  ui_line
  nav_hint
  read_choice_strict c "请选择 [1-3]" "1 2 3"
  case "$c" in
    1) KAKAKE_HOME="/opt/kakake" ;;
    2) KAKAKE_HOME="$legacy" ;;
    3)
      read_choice custom "请输入绝对路径"
      [[ "$custom" == /* ]] || { warn "必须是绝对路径，已返回上一步"; return "$NAV_BACK"; }
      KAKAKE_HOME="$custom"
      ;;
    0) return "$NAV_BACK" ;;
    q|Q) return "$NAV_CANCEL" ;;
    *) KAKAKE_HOME="/opt/kakake" ;;
  esac
  ok "安装目录: $KAKAKE_HOME"
  return "$NAV_OK"
}

WIZ_EDITION=""
wizard_edition() {
  if (( AUTO_YES == 1 )); then
    WIZ_EDITION="${CLI_EDITION:-source}"
    ok "版本形态: $(edition_label "$WIZ_EDITION")（--yes，跳过选择）"
    return "$NAV_OK"
  fi
  ui_title "安装咔咔珂"
  ui_item 1 "源码版（需 Node，支持后台在线更新）"
  if is_portable_supported; then
    ui_item 2 "便携版（内置 Node，Linux x64）"
  else
    ui_item 2 "便携版（当前架构不支持）"
  fi
  ui_line
  nav_hint
  local c=""
  read_choice_strict c "请选择 [1-2]" "1 2"
  case "$c" in
    1) WIZ_EDITION="source" ;;
    2) if is_portable_supported; then WIZ_EDITION="portable"; else error "当前架构不支持便携版"; return "$NAV_CANCEL"; fi ;;
    0) return "$NAV_BACK" ;;
    q|Q) return "$NAV_CANCEL" ;;
    *) WIZ_EDITION="${WIZ_EDITION:-source}" ;;
  esac
  return "$NAV_OK"
}

# 根据当前版本形态与 CLI 参数决定下一步，CLI 指定的步骤自动跳过
wizard_next_step() {
  local cur="$1" nxt="" skip=0
  case "$cur" in
    home)     nxt=edition ;;
    edition)  [[ "$WIZ_EDITION" == "source" ]] && nxt=node || nxt=mirror ;;
    node)     nxt=mirror ;;
    mirror)   nxt=channel ;;
    channel)  if [[ "$WIZ_EDITION" == "source" && $WANT_REPO_HEAD -eq 0 ]]; then nxt=unsigned; else nxt=tag; fi ;;
    unsigned) nxt=tag ;;
    tag)      nxt=network ;;
    network)  nxt=confirm ;;
    *)        nxt=done ;;
  esac
  while [[ "$nxt" != "done" ]]; do
    skip=0
    case "$nxt" in
      mirror)  [[ -n "$CLI_MIRROR" ]] && skip=1 ;;
      channel) [[ -n "$CLI_TAG" ]] && skip=1 ;;
      tag)     [[ -n "$CLI_TAG" || $WANT_REPO_HEAD -eq 1 ]] && skip=1 ;;
    esac
    (( skip )) || break
    case "$nxt" in
      mirror)  nxt=channel ;;
      channel) nxt=tag ;;
      tag)     nxt=network ;;
    esac
  done
  printf '%s' "$nxt"
}

write_install_phase() {
  printf '%s\n' "$1" > "$KAKAKE_HOME/.kakake-install-phase" 2>/dev/null || true
}

# 前台跟随后台任务刷新进度条，直到完成/失败/进程消失。
# 后台仍是独立进程；中断跟随（Ctrl+C）不会杀掉真正的安装任务。
watch_install_progress() {
  local log="$1" state="" pct=5 pid="" tries=0 phase="" ipct=5 spct=0 elapsed=0
  local pidfile="$KAKAKE_HOME/.kakake-install.pid" phasefile="$KAKAKE_HOME/.kakake-install-phase"
  local t0="$(date +%s)"
  [[ -t 1 ]] || return 0

  __kakake_draw_bar() {
    local pct="$1" w=22 filled i out=""
    filled=$(( pct * w / 100 ))
    for (( i = 0; i < w; i++ )); do
      if (( i < filled )); then out+='█'; else out+='░'; fi
    done
    printf '%s' "$out"
  }
  __kakake_render() {
    local final="$1"
    elapsed=$(( $(date +%s) - t0 ))
    printf '\r\033[K安装 [%s] %3d%%  %2ds\n' "$(__kakake_draw_bar "$ipct")" "$ipct" "$elapsed"
    if [[ "$final" == "1" ]]; then
      printf '\r\033[K启动 [%s] %3d%%  %2ds\n' "$(__kakake_draw_bar "$spct")" "$spct" "$elapsed"
    else
      printf '\r\033[K启动 [%s] %3d%%  %2ds\033[A' "$(__kakake_draw_bar "$spct")" "$spct" "$elapsed"
    fi
  }

  while (( tries < 6 )) && [[ ! -s "$pidfile" ]]; do
    sleep 0.5
    tries=$(( tries + 1 ))
  done
  while :; do
    state="$(cat "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || printf '未知')"
    phase="$(cat "$phasefile" 2>/dev/null || true)"
    if [[ "$phase" == start:* ]]; then
      ipct=100
      spct="${phase#start:}"
      [[ "$spct" =~ ^[0-9]+$ ]] || spct=0
    else
      pct="$(grep -o '[0-9][0-9]*%' "$log" 2>/dev/null | tail -1 | tr -d '%')"
      [[ "$pct" =~ ^[0-9]+$ ]] || pct=5
      (( pct > 95 )) && pct=95
      ipct="$pct"
      spct=0
    fi
    case "$state" in
      done)
        ipct=100; spct=100
        __kakake_render 1
        return 0
        ;;
      failed)
        __kakake_render 0
        printf '\n'
        error "后台安装失败，详见 $log"
        return 1
        ;;
    esac
    __kakake_render 0
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && ! pid_is_alive "$pid"; then
      printf '\n'
      error "后台安装进程已中断（PID $pid 不存在），详见 $log"
      return 1
    fi
    sleep 1
  done
}

do_install() {
  local edition="" tag="" log="" channel="stable" rc=0 cur="home" nxt="" idx=0
  local -a HIST=()

  WIZ_EDITION=""
  [[ -n "$CLI_MIRROR" ]] && SELECTED_MIRROR="$CLI_MIRROR"
  [[ -n "$CLI_TAG" ]] && tag="$CLI_TAG"

  while [[ "$cur" != "done" ]]; do
    rc="$NAV_OK"
    case "$cur" in
      home)     choose_home || rc=$? ;;
      edition)
        if [[ -n "$CLI_EDITION" ]]; then
          WIZ_EDITION="$CLI_EDITION"
        else
          wizard_edition || rc=$?
        fi
        ;;
      node)     node_permission 1 || rc=$? ;;
      unsigned) unsigned_permission 1 || rc=$? ;;
      mirror)
        if [[ -n "$CLI_MIRROR" ]]; then
          SELECTED_MIRROR="$CLI_MIRROR"
        else
          choose_mirror 1 || rc=$?
        fi
        ;;
      channel)
        if [[ -z "$CLI_TAG" ]]; then choose_release_channel 1 || rc=$?; fi
        # 仓库 HEAD 天生无签名：在这里一次性征得同意，后面不再重复问 Release 签名
        if (( rc == NAV_OK && WANT_REPO_HEAD )); then unsigned_permission 1 || rc=$?; fi
        if (( WANT_REPO_HEAD )); then channel="repo-head"; elif [[ $WANT_PRERELEASE -eq 1 ]]; then channel="prerelease"; else channel="stable"; fi
        ;;
      tag)
        if [[ -n "$CLI_TAG" ]]; then
          tag="$CLI_TAG"
        else
          pick_tag tag "$channel" 1 || rc=$?
        fi
        ;;
      network)  configure_network 1 || rc=$? ;;
      confirm)
        if [[ -e "$KAKAKE_HOME" && -n "$(ls -A "$KAKAKE_HOME" 2>/dev/null)" ]]; then
          step_yes_no "目录 $KAKAKE_HOME 非空，继续会覆盖应用文件（保留数据）？" "Y" || rc=$?
          if (( rc == NAV_NO )); then info "已取消安装"; return 0; fi
        fi
        ;;
    esac

    if (( rc == NAV_BACK )); then
      if (( ${#HIST[@]} > 0 )); then
        idx=$(( ${#HIST[@]} - 1 ))
        cur="${HIST[$idx]}"
        unset "HIST[$idx]"
        HIST=("${HIST[@]}")
      else
        info "已取消安装"
        return 0
      fi
      continue
    fi
    if (( rc == NAV_CANCEL )); then
      info "已取消安装"
      return 0
    fi
    HIST+=("$cur")
    cur="$(wizard_next_step "$cur")"
  done

  edition="$WIZ_EDITION"
  [[ "$edition" == "source" || "$edition" == "portable" ]] || { error "未知版本形态: $edition"; return 1; }
  [[ "$edition" == "source" ]] || { BG_UNSIGNED=0; WANT_REPO_HEAD=0; }
  if (( WANT_REPO_HEAD )); then
    tag="repo-head"
  fi
  info "目标版本: $tag"

  mkdir -p "$KAKAKE_HOME" 2>/dev/null || true
  migrate_existing_data "$KAKAKE_HOME"
  migrate_legacy_node
  log="$KAKAKE_HOME/install.log"
  : > "$log" 2>/dev/null || log="${TMPDIR:-/tmp}/kakake-install.$$.log"
  printf 'running\n' > "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || true
  rm -f "$KAKAKE_HOME/.kakake-install.pid" 2>/dev/null || true
  write_network_config || warn "写入网络配置失败"
  # 命令必须在后台任务启动前就位：否则脚本刚提示“输入 kakake 查看进度”，
  # 用户敲命令时后台安装还没走到 install_script_and_command，必然 command not found。
  install_script_and_command || warn "kakake 命令未就绪，可用 bash $SELF_PATH 呼出菜单"

  # 进度条只由 watch_install_progress 统一绘制，这里不再先画一帧，避免两条进度条叠加。
  local -a envs=(
    env
    "KAKAKE_BG_EDITION=$edition"
    "KAKAKE_BG_TAG=$tag"
    "KAKAKE_BG_MIRROR=$SELECTED_MIRROR"
    "KAKAKE_BG_PORT=$BG_PORT"
    "KAKAKE_BG_HOST=$BG_HOST"
    "KAKAKE_BG_UNSIGNED=$BG_UNSIGNED"
    "KAKAKE_HOME=$KAKAKE_HOME"
    "KAKAKE_NODE_HOME=$NODE_HOME"
    "KAKAKE_BG_REPO_HEAD=$WANT_REPO_HEAD"
    "KAKAKE_BG_BRANCH=$REPO_BRANCH"
  )
  if command -v setsid >/dev/null 2>&1; then
    setsid nohup "${envs[@]}" bash "$SELF_PATH" --_background-install >>"$log" 2>&1 < /dev/null &
  else
    "${envs[@]}" bash "$SELF_PATH" --_background-install >>"$log" 2>&1 < /dev/null &
  fi
  disown 2>/dev/null || true
  ok "安装任务已启动，日志: $log"
  watch_install_progress "$log" || warn "进度跟随结束，请用「控制」菜单复核结果"
  ok "kakake → 控制 → 查看进度"
}

# 安装收尾自检：防止“状态 done 但目录是空的”这种假成功。
verify_install_result() {
  local edition="$1" f="" missing=0 cnt=""
  local -a required=("$KAKAKE_HOME/kakake.sh" "$KAKAKE_HOME/data/config.json" "$KAKAKE_HOME/start.sh")
  if [[ "$edition" == "source" ]]; then
    required+=("$KAKAKE_HOME/package.json" "$KAKAKE_HOME/scripts/bootstrap.mjs")
  else
    required+=("$KAKAKE_HOME/packages/server/main.mjs")
  fi
  for f in "${required[@]}"; do
    if [[ ! -e "$f" ]]; then
      error "安装校验失败：缺少 $f"
      missing=1
    fi
  done
  (( missing )) && return 1
  cnt="$(find "$KAKAKE_HOME" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"
  ok "安装校验通过：顶层条目 ${cnt:-0}，关键文件齐全"
  return 0
}

do_background_install() {
  CLI_EDITION="${KAKAKE_BG_EDITION:-}"
  CLI_TAG="${KAKAKE_BG_TAG:-}"
  CLI_MIRROR="${KAKAKE_BG_MIRROR:-}"
  SELECTED_MIRROR="$CLI_MIRROR"
  BG_PORT="${KAKAKE_BG_PORT:-8787}"
  BG_HOST="${KAKAKE_BG_HOST:-0.0.0.0}"
  BG_UNSIGNED="${KAKAKE_BG_UNSIGNED:-0}"
  WANT_REPO_HEAD="${KAKAKE_BG_REPO_HEAD:-0}"
  REPO_BRANCH="${KAKAKE_BG_BRANCH:-main}"
  AUTO_YES=1
  ALLOW_UNSIGNED="$BG_UNSIGNED"

  local edition="$CLI_EDITION" tag="$CLI_TAG" payload=""
  printf 'running\n' > "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || true
  printf '%s\n' "$$" > "$KAKAKE_HOME/.kakake-install.pid" 2>/dev/null || true
  trap 'rm -f "$KAKAKE_HOME/.kakake-install.pid" 2>/dev/null || true; rm -f "$KAKAKE_HOME/.kakake-install-phase" 2>/dev/null || true; rm -rf "$WORK_TMP" 2>/dev/null || true' EXIT
  write_install_phase "install:8"
  progress_bar 8 "后台安装开始"

  if ! prepare_package "$edition" "$tag"; then
    printf 'failed\n' > "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || true
    error "后台安装失败：下载或验签未通过"
    return 1
  fi
  payload="$(extract_package "$PKG_FILE" "$PKG_FORMAT")" || {
    printf 'failed\n' > "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || true
    return 1
  }
  write_install_phase "install:74"
  apply_package "$edition" "$payload" || {
    printf 'failed\n' > "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || true
    return 1
  }
  write_install_phase "install:86"

  if [[ "$edition" == "source" ]]; then
    migrate_legacy_node
    ensure_node || warn "Node 未就绪，请在「控制」菜单重试"
    run_bootstrap_dry || warn "依赖/构建检查未通过，详见 install.log"
  fi
  write_install_phase "install:95"
  service_install_unit
  write_network_config || warn "写入网络配置失败"
  install_script_and_command || warn "kakake 命令安装失败，可直接用 bash $SELF_PATH"

  write_install_phase "start:0"
  if ! service_is_running; then
    service_start || warn "后台启动失败，请在「控制」菜单点启动"
  fi
  write_install_phase "start:100"
  if ! verify_install_result "$edition"; then
    printf 'failed\n' > "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || true
    error "安装目录内容不完整，状态标记为失败；详见 $KAKAKE_HOME/install.log"
    return 1
  fi
  printf 'done\n' > "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || true
  write_install_phase "done"
  progress_bar 100 "后台安装完成"
  ok "安装完成：http://${BG_HOST}:${BG_PORT}（日志 $KAKAKE_HOME/install.log）"
}

do_update() {
  detect_edition >/dev/null
  if [[ "$CURRENT_EDITION" == "unknown" ]]; then
    error "未检测到已安装的咔咔珂，请先 --install"
    return 1
  fi
  local edition="$CURRENT_EDITION" tag="" channel="stable" rc=0 cur="mirror" nxt="" idx=0
  local -a HIST=()
  WIZ_EDITION="$edition"
  WANT_REPO_HEAD=0

  [[ -n "$CLI_MIRROR" ]] && SELECTED_MIRROR="$CLI_MIRROR"
  [[ -n "$CLI_TAG" ]] && tag="$CLI_TAG"

  while [[ "$cur" != "done" ]]; do
    rc="$NAV_OK"
    case "$cur" in
      mirror)
        if [[ -n "$CLI_MIRROR" ]]; then
          SELECTED_MIRROR="$CLI_MIRROR"
        else
          choose_mirror 1 || rc=$?
        fi
        ;;
      channel)
        if [[ -z "$CLI_TAG" ]]; then choose_release_channel 1 || rc=$?; fi
        if (( rc == NAV_OK && WANT_REPO_HEAD )); then
          unsigned_permission 1 || rc=$?
          ALLOW_UNSIGNED="$BG_UNSIGNED"
        fi
        if (( WANT_REPO_HEAD )); then channel="repo-head"; elif [[ $WANT_PRERELEASE -eq 1 ]]; then channel="prerelease"; else channel="stable"; fi
        ;;
      tag)
        if [[ -n "$CLI_TAG" ]]; then
          tag="$CLI_TAG"
        else
          pick_tag tag "$channel" 1 || rc=$?
        fi
        ;;
    esac

    if (( rc == NAV_BACK )); then
      if (( ${#HIST[@]} > 0 )); then
        idx=$(( ${#HIST[@]} - 1 ))
        cur="${HIST[$idx]}"
        unset "HIST[$idx]"
        HIST=("${HIST[@]}")
      else
        info "已取消更新"
        return 0
      fi
      continue
    fi
    if (( rc == NAV_CANCEL )); then
      info "已取消更新"
      return 0
    fi
    HIST+=("$cur")
    case "$cur" in
      mirror)  nxt="channel" ;;
      channel) nxt="tag" ;;
      *)       nxt="done" ;;
    esac
    [[ "$nxt" == "channel" && -n "$CLI_TAG" ]] && nxt="tag"
    [[ "$nxt" == "tag" && ( -n "$CLI_TAG" || $WANT_REPO_HEAD -eq 1 ) ]] && nxt="done"
    cur="$nxt"
  done

  (( WANT_REPO_HEAD )) && tag="repo-head"
  if [[ "$(current_version)" == "${tag#v}" || "$(current_version)" == "$tag" ]]; then
    warn "当前已是 $tag，仍将继续重装"
  fi

  prepare_package "$edition" "$tag" || return 1
  local payload
  payload="$(extract_package "$PKG_FILE" "$PKG_FORMAT")" || return 1
  apply_package "$edition" "$payload" || return 1

  if [[ "$edition" == "source" ]]; then
    ensure_node || warn "Node 未就绪"
    run_bootstrap_dry
  fi
  show_status
  ok "更新完成"
}

do_uninstall() {
  detect_edition >/dev/null
  if [[ "$CURRENT_EDITION" == "unknown" ]]; then
    info "未检测到咔咔珂安装"
    return 0
  fi
  if ! ask_yes_no "确认卸载 $KAKAKE_HOME 中的咔咔珂？" "N"; then
    info "已取消"
    return 0
  fi
  service_stop >/dev/null 2>&1 || true
  local keep="N"
  if ask_yes_no "是否备份 data / plugins / plugins_two / config 后再删除？" "Y"; then
    keep="Y"
  fi
  if [[ "$keep" == "Y" ]]; then
    local bak="${KAKAKE_HOME}.bak.$(date +%Y%m%d%H%M%S)"
    mkdir -p "$bak"
    local d
    for d in "${PROTECTED_DIRS[@]}"; do
      [[ -e "$KAKAKE_HOME/$d" ]] && cp -a "$KAKAKE_HOME/$d" "$bak/$d" 2>/dev/null || true
    done
    ok "用户数据已备份到 $bak"
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable "$AUTOSTART_UNIT" >/dev/null 2>&1 || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  [[ -f "$UNIT_FILE" ]] && rm -f "$UNIT_FILE" 2>/dev/null || true
  rm -f "$(termux_boot_script_path)" 2>/dev/null || true
  rm -rf "$KAKAKE_HOME" 2>/dev/null || true
  ok "卸载完成"
}

do_self_update() {
  local tmp="$WORK_TMP/kakake.sh.new"
  info "检查 kakake.sh 自身更新..."
  if ! http_download "$(prefix_url "$UPDATE_URL")" "$tmp" "下载新版 kakake.sh"; then
    error "下载失败"
    return 1
  fi
  if ! head -1 "$tmp" | grep -q '^#!' || ! grep -q 'SCRIPT_VERSION=' "$tmp"; then
    error "下载内容不像 kakake.sh，拒绝覆盖"
    return 1
  fi
  bash -n "$tmp" 2>/dev/null || { error "新版脚本语法检查失败"; return 1; }
  local new_ver
  new_ver="$(grep -o 'readonly SCRIPT_VERSION="[^"]*"' "$tmp" | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
  if [[ "$new_ver" == "$SCRIPT_VERSION" ]]; then
    ok "已是最新 kakake.sh v$SCRIPT_VERSION"
    return 0
  fi
  if ! ask_yes_no "更新 kakake.sh v$SCRIPT_VERSION → v${new_ver:-未知}？" "Y"; then
    info "已取消"
    return 0
  fi
  # 可能同时存在「用户直接运行的脚本」和「kakake 命令实际执行的受管副本」，两处都要更新，
  # 否则会出现提示已更新、再跑 kakake 还是旧版本的情况。
  local managed="$KAKAKE_HOME/kakake.sh" stamp
  stamp="$(date +%Y%m%d%H%M%S)"
  cp -a "$SELF_PATH" "${SELF_PATH}.bak.${stamp}" 2>/dev/null || true
  install -m 755 "$tmp" "$SELF_PATH" 2>/dev/null || {
    error "覆盖 $SELF_PATH 失败，请检查权限（建议 sudo bash kakake.sh --self-update）"
    return 1;
  }
  if [[ "$managed" != "$SELF_PATH" ]]; then
    mkdir -p "$KAKAKE_HOME" 2>/dev/null || true
    [[ -f "$managed" ]] && cp -a "$managed" "${managed}.bak.${stamp}" 2>/dev/null || true
    install -m 755 "$tmp" "$managed" 2>/dev/null || {
      warn "受管副本 $managed 覆盖失败，kakake 命令可能仍显示旧版本"
    }
  fi
  ok "kakake.sh 已更新到 v${new_ver:-未知}，正在用新脚本重启"
  # SCRIPT_VERSION 是 readonly，当前进程不会变；直接 exec 新脚本，界面立刻显示新版本。
  local exec_target="$managed"
  [[ -f "$exec_target" ]] || exec_target="$SELF_PATH"
  exec /bin/bash "$exec_target" "$@"
}

show_auth_key() {
  local f="$KAKAKE_HOME/data/auth-key.json"
  if [[ ! -f "$f" ]]; then
    error "未找到登录密钥: $f"
    return 1
  fi
  ui_title "后台登录密钥"
  cat "$f"
  printf '\n'
  ui_line
  warn "请勿把密钥发给他人或提交到公开仓库"
}

service_menu() {
  while :; do
    (( STDIN_EOF )) && return 0
    ui_title "服务管理"
    ui_item 1 "启动"
    ui_item 2 "停止"
    ui_item 3 "重启"
    ui_item 4 "查看状态"
    ui_item 0 "返回"
    ui_line
    local c=""
    read_choice c "请选择"
    case "$c" in
      1) service_start ;;
      2) service_stop ;;
      3) service_restart ;;
      4) show_status ;;
      0) return 0 ;;
      *) warn "无效选择" ;;
    esac
    press_enter
  done
}

port_listening() {
  local p="${1:-8787}"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | grep -qE "[:.]${p}[[:space:]]" && return 0
  fi
  if command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | grep -qE "[:.]${p}[[:space:]]" && return 0
  fi
  ( exec 3<>"/dev/tcp/127.0.0.1/${p}" ) 2>/dev/null && { exec 3<&- 3>&-; return 0; }
  return 1
}

rebuild_web() {
  local node rc=0
  node="$(node_bin_path)"
  if ! node_supported "$node"; then
    error "未找到 Node 20+，无法重建 Web 控制台"
    return 1
  fi
  if service_is_running; then
    service_stop >/dev/null 2>&1 || true
  fi
  progress_bar 30 "强制重建 Web"
  spinner_start "正在强制重建 Web 控制台..."
  (
    cd "$KAKAKE_HOME" || exit 1
    export PATH="$(dirname "$node"):$PATH"
    KAKAKE_FORCE_WEB_BUILD=1 KAKAKE_BOOTSTRAP_DRY_RUN=1 "$node" scripts/bootstrap.mjs
  ) > "$WORK_TMP/rebuild-web.log" 2>&1 || rc=1
  spinner_stop
  if (( rc == 0 )); then
    progress_bar 100 "Web 重建完成"
    ok "Web 控制台已强制重建"
  else
    warn "Web 重建失败，详见重建日志"
    tail -20 "$WORK_TMP/rebuild-web.log" 2>/dev/null || true
  fi
  service_start >/dev/null 2>&1 || warn "重建后启动失败，请在控制菜单手动启动"
}

control_menu() {
  detect_edition >/dev/null
  local port="" running="" pstat="" install_state=""
  if [[ -f "$KAKAKE_HOME/data/config.json" ]]; then
    port="$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' "$KAKAKE_HOME/data/config.json" 2>/dev/null | head -1 | grep -o '[0-9]*' || true)"
  fi
  [[ -n "$port" ]] || port="8787"
  if service_is_running; then running="${C_GREEN}运行中${C_RESET}"; else running="${C_YELLOW}未运行${C_RESET}"; fi
  if port_listening "$port"; then pstat="${C_GREEN}正常${C_RESET}"; else pstat="${C_YELLOW}未监听${C_RESET}"; fi
  install_state="$(cat "$KAKAKE_HOME/.kakake-install-status" 2>/dev/null || printf '未知')"
  if [[ "$install_state" == "running" ]]; then
    local pid=""
    pid="$(cat "$KAKAKE_HOME/.kakake-install.pid" 2>/dev/null || true)"
    if pid_is_alive "$pid"; then
      install_state="运行中（PID $pid）"
    else
      install_state="已中断（进程不存在，状态未更新）"
    fi
  fi

  ui_title "控制"
  ui_kv "安装目录" "$KAKAKE_HOME"
  ui_kv "当前形态" "$(edition_label "$CURRENT_EDITION")"
  ui_kv "运行状态" "$running"
  ui_kv "控制台端口" "$port（$pstat）"
  ui_kv "安装任务" "$install_state"
  ui_line
  ui_item 1 "启动"
  ui_item 2 "暂停（停止）"
  ui_item 3 "重启"
  if [[ "$CURRENT_EDITION" == "source" ]]; then
    ui_item 4 "重写构建 WEB 控制台"
  fi
  ui_item 0 "返回"
  ui_line
  local c=""
  read_choice c "请选择"
  case "$c" in
    1) service_start ;;
    2) service_stop ;;
    3) service_restart ;;
    4) if [[ "$CURRENT_EDITION" == "source" ]]; then rebuild_web; else warn "当前不是源码版，无此选项"; fi ;;
    0) return 0 ;;
    *) warn "无效选择" ;;
  esac
  press_enter
}

autostart_menu() {
  while :; do
    (( STDIN_EOF )) && return 0
    local mode="systemd（$AUTOSTART_UNIT）"
    (( IS_TERMUX == 1 )) && mode="Termux:Boot（$(termux_boot_script_path)）"
    ui_title "开机自启"
    ui_kv "管理对象" "咔咔珂（不影响 mk / NapCat）"
    ui_kv "当前形态" "$(edition_label "$(detect_edition)")"
    ui_kv "自启方式" "$mode"
    ui_kv "自启状态" "$(autostart_status_text)"
    ui_line
    ui_item 1 "开启 / 关闭（再选一次即关闭）"
    ui_item 0 "返回"
    ui_line
    local c=""
    read_choice c "请选择"
    case "$c" in
      1) autostart_toggle ;;
      0) return 0 ;;
      *) warn "无效选择" ;;
    esac
    press_enter
  done
}

node_menu() {
  local c="" node="" sys="" sysver="" rc=0
  while :; do
    (( STDIN_EOF )) && return 0
    node="$NODE_HOME/bin/node"
    sys="$(command -v node 2>/dev/null || true)"
    sysver="未找到"
    [[ -n "$sys" ]] && sysver="$("$sys" -v 2>/dev/null || printf '未知')"

    ui_title "私有 Node 管理"
    ui_kv "私有目录" "$NODE_HOME"
    if [[ -x "$node" ]]; then
      ui_kv "私有版本" "$("$node" -v 2>/dev/null || printf '未知')"
    else
      ui_kv "私有版本" "未安装"
    fi
    ui_kv "系统 Node" "${sysver}（${sys:-无}）"
    ui_kv "建议版本" "v${NODE_VERSION}"
    ui_line
    ui_item 1 "安装 / 升级私有 Node v${NODE_VERSION}"
    ui_item 2 "删除私有 Node"
    ui_item 0 "返回"
    ui_line
    read_choice_strict c "请选择 [0-2]" "1 2"
    case "$c" in
      1)
        FORCE_NODE_INSTALL=1
        ensure_node
        rc=$?
        FORCE_NODE_INSTALL=0
        (( rc == 0 )) && ok "私有 Node 已就绪: $NODE_HOME/bin/node"
        ;;
      2)
        [[ -d "$NODE_HOME" ]] || { info "私有 Node 未安装"; press_enter; continue; }
        step_yes_no "确认删除 $NODE_HOME？删除后若系统没有 Node 20+，源码版将无法启动" "N"; rc=$?
        if (( rc == NAV_OK )); then
          if rm -rf "$NODE_HOME" 2>/dev/null; then
            ok "已删除 $NODE_HOME"
          else
            error "删除失败，请检查权限"
          fi
        fi
        ;;
      0) return 0 ;;
    esac
    press_enter
  done
}

main_menu() {
  while :; do
    (( STDIN_EOF )) && return 0
    ui_title "咔咔珂 kakake.sh"
    ui_kv "安装目录" "$KAKAKE_HOME"
    ui_kv "当前形态" "$(edition_label "$(detect_edition)")"
    ui_line
    ui_item 1 "安装咔咔珂"
    ui_item 2 "更新咔咔珂"
    ui_item 3 "卸载咔咔珂"
    ui_item 4 "控制"
    ui_item 5 "开机自启"
    ui_item 6 "启动 / 停止 / 重启"
    ui_item 7 "运行状态"
    ui_item 8 "查看登录密钥"
    ui_item 9 "切换下载镜像（当前: $SELECTED_MIRROR）"
    ui_item 10 "更新 kakake.sh 自身"
    ui_item 11 "私有 Node 管理"
    ui_item 0 "退出"
    ui_line
    local c=""
    read_choice c "请选择"
    case "$c" in
      1) do_install ;;
      2) do_update ;;
      3) do_uninstall ;;
      4) control_menu ;;
      5) autostart_menu ;;
      6) service_menu ;;
      7) show_status ;;
      8) show_auth_key ;;
      9) choose_mirror ;;
      10) do_self_update ;;
      11) node_menu ;;
      0) info "再见"; return 0 ;;
      *) warn "无效选择" ;;
    esac
    press_enter
  done
}

usage() {
  cat <<EOF
kakake.sh v${SCRIPT_VERSION} —— 咔咔珂专属安装与管理脚本

用法:
  bash kakake.sh [选项]

选项:
  -h, --help                  显示帮助
  -V, --version               显示脚本版本
      --install               安装咔咔珂
      --update                更新咔咔珂
      --uninstall             卸载咔咔珂
      --start | --stop | --restart
      --status                查看状态
      --key                   查看登录密钥
      --autostart             管理咔咔珂开机自启
      --self-update           更新 kakake.sh 自身

安装/更新附加参数:
      --edition source|portable
      --tag v0.7.1-beta.2
      --mirror github|gh_proxy|catmak|ghfast
      --yes                   全部确认
      --allow-unsigned        允许未签名包（风险自担）

环境变量:
  KAKAKE_HOME    安装目录（默认 root: /opt/kakake，普通用户: \$HOME/kakake）
  KAKAKE_NODE_HOME 私有 Node 目录（默认 root: /opt/kakake-node）
  NO_COLOR=1     关闭彩色输出
EOF
}

# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------
# 帮助 / 版本不需要初始化安装路径，避免多余提示
for _arg in "$@"; do
  case "$_arg" in
    -h|--help) usage; exit 0 ;;
    -V|--version) printf 'kakake.sh v%s\n' "$SCRIPT_VERSION"; exit 0 ;;
  esac
done

detect_env

if (( $# == 0 )); then
  main_menu
  exit 0
fi

ACTION=""
while (( $# > 0 )); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -V|--version) printf 'kakake.sh v%s\n' "$SCRIPT_VERSION"; exit 0 ;;
    --install) ACTION="install" ;;
    --update) ACTION="update" ;;
    --uninstall) ACTION="uninstall" ;;
    --start) ACTION="start" ;;
    --stop) ACTION="stop" ;;
    --restart) ACTION="restart" ;;
    --status) ACTION="status" ;;
    --key) ACTION="key" ;;
    --autostart) ACTION="autostart" ;;
    --self-update) ACTION="self-update" ;;
    --_background-install) ACTION="background-install" ;;
    --edition) CLI_EDITION="${2:-}"; shift ;;
    --tag) CLI_TAG="${2:-}"; shift ;;
    --mirror) CLI_MIRROR="${2:-}"; shift ;;
    --yes) CLI_YES=1 ;;
    --allow-unsigned) CLI_ALLOW_UNSIGNED=1 ;;
    *) error "未知参数: $1"; usage; exit 1 ;;
  esac
  shift
done

AUTO_YES="$CLI_YES"
ALLOW_UNSIGNED="$CLI_ALLOW_UNSIGNED"

case "$ACTION" in
  # 交互终端下装完后台任务后留在菜单，方便直接选「控制」看进度；
  # 管道/CI 非交互时保持原来的执行完即退出。
  install)    do_install; [[ -t 0 && -t 1 ]] && main_menu ;;
  update)     do_update ;;
  uninstall)  do_uninstall ;;
  start)      service_start ;;
  stop)       service_stop ;;
  restart)    service_restart ;;
  status)     show_status ;;
  key)        show_auth_key ;;
  autostart)  autostart_menu ;;
  self-update) do_self_update ;;
  background-install) do_background_install ;;
  "")         main_menu ;;
  *)          error "未指定操作"; usage; exit 1 ;;
esac
