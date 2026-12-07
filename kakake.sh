#!/usr/bin/env bash
# kakake.sh —— 咔咔珂（kakake）专属 Linux / Termux 安装与管理脚本
#
# 用法:
#   bash kakake.sh                      交互式菜单
#   sudo bash kakake.sh --install       安装（可配 --edition / --tag / --mirror / --yes）
#   sudo bash kakake.sh --update        更新咔咔珂
#   bash kakake.sh --status             查看状态
#   bash kakake.sh --self-update        更新 kakake.sh 自身
#
# 设计目标：不依赖 mk，彩色 TUI、交互菜单、进度提示、GitHub Releases 验签、保留用户数据。

set -uo pipefail
IFS=$'\n\t'

readonly SCRIPT_VERSION="1.0.0"
readonly GH_REPO="tc-404/kakake"
readonly GH_API="https://api.github.com/repos/${GH_REPO}"
readonly GH_RELEASE="https://github.com/${GH_REPO}/releases"
readonly RAW_BASE="https://raw.githubusercontent.com/${GH_REPO}/main"
readonly UPDATE_URL="${RAW_BASE}/kakake.sh"
readonly SIGN_KEY_ID="kakake-2026"
readonly SIGN_PUB_B64='MCowBQYDK2VwAyEAi8HqXWglxnFU9wRglCCd468qC9gFbNEK9juVix+4sK8='
readonly NODE_VERSION="22.23.4"

# 可由命令行覆盖
CLI_EDITION=""
CLI_TAG=""
CLI_MIRROR=""
CLI_YES=0
CLI_ALLOW_UNSIGNED=0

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
  printf '%s╰──────────────────────────────────────────────╯%s\n' "$C_CYAN" "$C_RESET"
}

ui_item() {
  printf '  %s[%s]%s %s\n' "$C_CYAN" "$1" "$C_RESET" "$2"
}

ui_kv() {
  printf '  %s%-16s%s %s\n' "$C_DIM" "$1" "$C_RESET" "$2"
}

info()  { printf '%s[INFO]%s %s\n'    "$C_BLUE"   "$C_RESET" "$*"; }
ok()    { printf '%s[ OK ]%s %s\n'    "$C_GREEN"  "$C_RESET" "$*"; }
warn()  { printf '%s[WARN]%s %s\n'    "$C_YELLOW" "$C_RESET" "$*"; }
error() { printf '%s[ERROR]%s %s\n'   "$C_RED"    "$C_RESET" "$*" >&2; }

press_enter() {
  [[ -t 0 && -t 1 ]] || return 0
  printf '\n%s按回车继续...%s' "$C_DIM" "$C_RESET"
  read -r _ || true
}

read_choice() {
  local __var="$1" prompt="${2:-请选择}"
  printf '%s%s%s ' "$C_BOLD" "$prompt" "$C_RESET"
  local reply=""
  IFS= read -r reply || reply=""
  printf -v "$__var" '%s' "$reply"
}

ask_yes_no() {
  local prompt="$1" default="${2:-N}" ans=""
  (( AUTO_YES == 1 )) && return 0
  printf '%s [%s]: ' "$prompt" "$default"
  IFS= read -r ans || ans=""
  ans="${ans:-$default}"
  [[ "$ans" =~ ^[Yy]$ ]]
}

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
  case "$(uname -m)" in
    x86_64|amd64) ARCH_TOKEN="x64" ;;
    aarch64|arm64) ARCH_TOKEN="arm64" ;;
    *) ARCH_TOKEN="other" ;;
  esac

  if [[ -z "$KAKAKE_HOME" ]]; then
    if [[ $EUID -eq 0 ]]; then
      KAKAKE_HOME="/opt/kakake"
    else
      KAKAKE_HOME="${HOME:-/root}/kakake"
      warn "未指定 KAKAKE_HOME，使用用户目录: $KAKAKE_HOME（系统服务安装建议 sudo）"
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
  ui_title "选择下载镜像"
  ui_item 1 "GitHub 官方（国际 / 港澳台）"
  ui_item 2 "gh-proxy.com（大陆加速）"
  ui_item 3 "gh.catmak.name（大陆加速）"
  ui_item 4 "ghfast.top（大陆加速）"
  ui_item 5 "自动测速选择"
  ui_line
  local c=""
  read_choice c "请选择 [1-5]"
  case "$c" in
    1) SELECTED_MIRROR="github" ;;
    2) SELECTED_MIRROR="gh_proxy" ;;
    3) SELECTED_MIRROR="catmak" ;;
    4) SELECTED_MIRROR="ghfast" ;;
    5)
      local best="github" best_t="999" id t
      for id in github gh_proxy catmak ghfast; do
        SELECTED_MIRROR="$id"
        t="$(probe_mirror)"
        printf '  %-24s %ss\n' "$id" "$t"
        if awk -v a="$t" -v b="$best_t" 'BEGIN{exit !(a+0 < b+0)}'; then best="$id"; best_t="$t"; fi
      done
      SELECTED_MIRROR="$best"
      ok "已选用: $best"
      ;;
    *) SELECTED_MIRROR="${SELECTED_MIRROR:-github}" ;;
  esac
  ui_kv "当前镜像" "$SELECTED_MIRROR"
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
  local __out="$1" mode="${2:-any}" chosen=""
  if [[ -n "$CLI_TAG" ]]; then
    printf -v "$__out" '%s' "$CLI_TAG"
    return 0
  fi
  if ! fetch_releases; then
    warn "GitHub 版本列表读取失败，可手动输入 tag"
    read_choice chosen "请输入 tag（如 v0.7.1-beta.1）"
    printf -v "$__out" '%s' "$chosen"
    return 0
  fi

  local i tag pre
  case "$mode" in
    stable)
      for i in "${!REL_TAGS[@]}"; do
        if [[ "${REL_PRE[$i]}" == "0" && "${REL_TAGS[$i]}" != *-* ]]; then
          printf -v "$__out" '%s' "${REL_TAGS[$i]}"
          return 0
        fi
      done
      # 没有正式版时退化到最新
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
    tag="${REL_TAGS[$i]}"; pre="${REL_PRE[$i]}"
    if [[ "$pre" == "1" || "$tag" == *-* ]]; then
      ui_item "$((i + 1))" "${tag} ${C_YELLOW}(预发布)${C_RESET}"
    else
      ui_item "$((i + 1))" "${tag}"
    fi
  done
  ui_item m "手动输入 tag"
  ui_item 0 "取消"
  ui_line
  read_choice chosen "请选择"
  if [[ "$chosen" == "0" ]]; then
    return 1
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
  if ask_yes_no "仍然继续安装吗？" "N"; then
    PKG_UNSIGNED=1
    return 0
  fi
  return 1
}

prepare_package() {
  local edition="$1" tag="$2" asset="" url="" sig_url="" ext="" fallback=0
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
  url="$(prefixed_release_url "$tag" "$asset")"
  sig_url="${url}.sig"
  local sig_file="$WORK_TMP/package.sig"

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

  if (( fallback == 0 )); then
    if ! http_download "$sig_url" "$sig_file" "下载签名"; then
      warn "签名下载失败，包体保留待确认"
      : > "$sig_file"
    fi
  else
    : > "$sig_file"
  fi

  verify_signature "$PKG_FILE" "$sig_file" || return 1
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
  spinner_start "正在解压..."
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
  spinner_stop
  (( rc == 0 )) || { error "解压失败"; return 1; }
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
      cp -a "$KAKAKE_HOME/$d" "$PRESERVE_DIR/$d" 2>/dev/null || true
    fi
  done
  ok "已暂存用户数据（data / log / plugins / plugins_two / config）"
}

restore_user_data() {
  local d
  for d in "${PROTECTED_DIRS[@]}"; do
    if [[ -e "$PRESERVE_DIR/$d" ]]; then
      mkdir -p "$KAKAKE_HOME"
      cp -a "$PRESERVE_DIR/$d" "$KAKAKE_HOME/$d" 2>/dev/null || true
    fi
  done
  # kakake.sh 自身不随应用包覆盖，脚本自更新单独管理
  if [[ -f "$SELF_PATH" && "$SELF_PATH" == "$KAKAKE_HOME/kakake.sh" ]]; then
    :
  fi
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
  if service_is_running; then
    stop_was_running=1
    service_stop >/dev/null 2>&1 || true
  fi

  backup_user_data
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
  ok "应用文件已更新（版本数据保留）"
}

# ---------------------------------------------------------------------------
# Node 保障（源码版）
# ---------------------------------------------------------------------------
node_bin_path() {
  if [[ -x "$KAKAKE_HOME/.kakake-node/bin/node" ]]; then
    printf '%s' "$KAKAKE_HOME/.kakake-node/bin/node"
  elif command -v node >/dev/null 2>&1; then
    command -v node
  else
    printf ''
  fi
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
  if node_supported "$node"; then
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
  local dest="$KAKAKE_HOME/.kakake-node"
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

service_is_running() {
  if command -v systemctl >/dev/null 2>&1 && [[ -f "$UNIT_FILE" ]]; then
    systemctl is-active --quiet kakake.service 2>/dev/null && return 0
    return 1
  fi
  local pid_file="$KAKAKE_HOME/log/kakake.pid"
  [[ -f "$pid_file" ]] || return 1
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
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
  local entry
  entry="$(entry_script)"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Kakake - multi-platform bot plugin framework
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${KAKAKE_HOME}
Environment=KAKAKE_MANAGED_RELAUNCH=1
ExecStart=/bin/bash ${entry}
Restart=on-failure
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
  local entry pid_file
  entry="$(entry_script)"
  [[ -f "$entry" ]] || { error "未找到启动脚本: $entry"; return 1; }
  if command -v systemctl >/dev/null 2>&1 && [[ -f "$UNIT_FILE" ]]; then
    systemctl start kakake.service 2>/dev/null || { error "systemctl 启动失败"; return 1; }
    ok "服务已启动"
    return 0
  fi
  mkdir -p "$KAKAKE_HOME/log" 2>/dev/null || true
  pid_file="$KAKAKE_HOME/log/kakake.pid"
  nohup bash "$entry" > "$KAKAKE_HOME/log/termux.out" 2>&1 &
  printf '%s\n' "$!" > "$pid_file"
  ok "已后台启动（PID $(cat "$pid_file")）"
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
  if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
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
do_install() {
  local edition="" tag="" mirror_choice=""
  if [[ -n "$CLI_EDITION" ]]; then
    edition="$CLI_EDITION"
  else
    ui_title "安装咔咔珂"
    ui_item 1 "源码版（需 Node，支持后台在线更新）"
    if is_portable_supported; then
      ui_item 2 "便携版（内置 Node，Linux x64）"
    else
      ui_item 2 "便携版（当前架构不支持）"
    fi
    ui_item 0 "取消"
    ui_line
    read_choice edition "请选择版本形态"
    case "$edition" in
      1) edition="source" ;;
      2) if is_portable_supported; then edition="portable"; else error "当前架构不支持便携版"; return 1; fi ;;
      *) info "已取消"; return 0 ;;
    esac
  fi
  [[ "$edition" == "source" || "$edition" == "portable" ]] || { error "未知版本形态: $edition"; return 1; }

  if [[ -n "$CLI_MIRROR" ]]; then
    SELECTED_MIRROR="$CLI_MIRROR"
  else
    choose_mirror
  fi

  pick_tag tag stable || return 0
  info "目标版本: $tag"

  if [[ -e "$KAKAKE_HOME" && -n "$(ls -A "$KAKAKE_HOME" 2>/dev/null)" ]]; then
    if ! ask_yes_no "目录 $KAKAKE_HOME 非空，继续会覆盖应用文件（保留数据）？" "N"; then
      info "已取消"
      return 0
    fi
  fi

  prepare_package "$edition" "$tag" || return 1
  local payload
  payload="$(extract_package "$PKG_FILE" "$PKG_FORMAT")" || return 1
  apply_package "$edition" "$payload" || return 1

  if [[ "$edition" == "source" ]]; then
    ensure_node || warn "Node 未就绪，请稍后手动安装 Node 20+"
    run_bootstrap_dry
  fi
  service_install_unit

  if ask_yes_no "现在启动咔咔珂吗？" "Y"; then
    service_start || true
  fi
  show_status
  ok "安装完成，浏览器打开 http://127.0.0.1:8787"
}

do_update() {
  detect_edition >/dev/null
  if [[ "$CURRENT_EDITION" == "unknown" ]]; then
    error "未检测到已安装的咔咔珂，请先 --install"
    return 1
  fi
  local edition="$CURRENT_EDITION" tag=""

  if [[ -n "$CLI_MIRROR" ]]; then
    SELECTED_MIRROR="$CLI_MIRROR"
  else
    choose_mirror
  fi
  pick_tag tag any || return 0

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
  [[ -f "$UNIT_FILE" ]] && rm -f "$UNIT_FILE" 2>/dev/null || true
  command -v systemctl >/dev/null 2>&1 && systemctl daemon-reload 2>/dev/null || true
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
  cp -a "$SELF_PATH" "${SELF_PATH}.bak.$(date +%Y%m%d%H%M%S)" 2>/dev/null || true
  install -m 755 "$tmp" "$SELF_PATH" 2>/dev/null || {
    error "覆盖失败，请检查权限（建议 sudo bash kakake.sh --self-update）"
    return 1;
  }
  ok "kakake.sh 已更新到 v${new_ver:-未知}，请重新运行"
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

main_menu() {
  while :; do
    ui_title "咔咔珂 kakake.sh v${SCRIPT_VERSION}"
    ui_kv "安装目录" "$KAKAKE_HOME"
    ui_kv "当前形态" "$(edition_label "$(detect_edition)")"
    ui_line
    ui_item 1 "安装咔咔珂"
    ui_item 2 "更新咔咔珂"
    ui_item 3 "卸载咔咔珂"
    ui_item 4 "启动 / 停止 / 重启"
    ui_item 5 "运行状态"
    ui_item 6 "查看登录密钥"
    ui_item 7 "切换下载镜像（当前: $SELECTED_MIRROR）"
    ui_item 8 "更新 kakake.sh 自身"
    ui_item 0 "退出"
    ui_line
    local c=""
    read_choice c "请选择"
    case "$c" in
      1) do_install ;;
      2) do_update ;;
      3) do_uninstall ;;
      4) service_menu ;;
      5) show_status ;;
      6) show_auth_key ;;
      7) choose_mirror ;;
      8) do_self_update ;;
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
      --self-update           更新 kakake.sh 自身

安装/更新附加参数:
      --edition source|portable
      --tag v0.7.1-beta.1
      --mirror github|gh_proxy|catmak|ghfast
      --yes                   全部确认
      --allow-unsigned        允许未签名包（风险自担）

环境变量:
  KAKAKE_HOME    安装目录（默认 root: /opt/kakake，普通用户: \$HOME/kakake）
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
    --self-update) ACTION="self-update" ;;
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
  install)    do_install ;;
  update)     do_update ;;
  uninstall)  do_uninstall ;;
  start)      service_start ;;
  stop)       service_stop ;;
  restart)    service_restart ;;
  status)     show_status ;;
  key)        show_auth_key ;;
  self-update) do_self_update ;;
  "")         main_menu ;;
  *)          error "未指定操作"; usage; exit 1 ;;
esac
