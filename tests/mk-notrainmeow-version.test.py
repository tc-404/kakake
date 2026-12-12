"""NotRainMeow 版本解析与 Docker 更新的行为回归测试。

从真实的 mk 中提取函数体，用 stub 依赖后实际执行，断言输出行为。
覆盖三个缺陷：
  1. API 不可用时，备用解析从资产名里抠出的 tag 多了 NotRainMeow- 前缀；
  2. Docker 安装默认使用 latest 而不是官方发布 tag；
  3. Docker 模式更新时 latest 被 snowluma_ver_ge 误判为“已是最新”。
"""

from __future__ import annotations

import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
LINES = MK.read_text(encoding="utf-8", errors="replace").splitlines()


def extract_function(name: str) -> str:
    """按大括号配对从 mk 中切出一个完整 bash 函数定义。"""
    pattern = re.compile(r"^" + re.escape(name) + r"\s*\(\)\s*\{")
    for i, line in enumerate(LINES):
        if not pattern.match(line):
            continue
        depth = 0
        chunk: list[str] = []
        for j in range(i, len(LINES)):
            chunk.append(LINES[j])
            depth += LINES[j].count("{") - LINES[j].count("}")
            if j > i and depth == 0:
                return "\n".join(chunk)
        raise AssertionError(f"函数 {name} 没有闭合")
    raise AssertionError(f"mk 中找不到函数 {name}")


def run_bash(script: str) -> str:
    proc = subprocess.run(
        ["bash", "-c", script],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"bash 退出码 {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return proc.stdout


def test_api_primary_path_extracts_tag() -> None:
    """API 主路径必须从 tag_name JSON 字段提取出 v0.15.0。"""
    script = f"""
set -uo pipefail
NRM_HOST="example.invalid"
NRM_HOST_LEGACY="legacy.example.invalid"
NRM_RELEASE_API="https://example.invalid/api"
NRM_RELEASE_BASE="https://example.invalid/dl"
curl() {{
    printf '%s' '{{"tag_name":"v0.15.0","name":"NotRainMeow 0.15.0"}}'
}}
{extract_function("nrm_latest_tag")}
nrm_latest_tag
"""
    got = run_bash(script).strip()
    assert got == "v0.15.0", f"API 主路径应得到 v0.15.0，实际得到 {got!r}"


def test_fallback_tag_strips_asset_prefix() -> None:
    """备用路径解析资产名必须得到 v0.15.0，而不是 NotRainMeow-v0.15.0。"""
    script = f"""
set -uo pipefail
NRM_HOST="example.invalid"
NRM_HOST_LEGACY="legacy.example.invalid"
NRM_RELEASE_API="https://example.invalid/api"
NRM_RELEASE_BASE="https://example.invalid/dl"
curl() {{
    printf '%s' '<html><a href="/NotRainMeow/releases/download/NotRainMeow-v0.15.0-lite.zip">lite</a></html>'
}}
{extract_function("nrm_latest_tag")}
nrm_latest_tag
"""
    got = run_bash(script).strip()
    assert got == "v0.15.0", f"备用解析应得到 v0.15.0，实际得到 {got!r}"


def test_docker_install_defaults_to_release_tag() -> None:
    """Docker 安装应从 release API 取版本 tag，写入版本文件并拉取官方 tag。"""
    with tempfile.TemporaryDirectory(prefix="nrm-test-") as tmp:
        script = f"""
set -uo pipefail
NRM_INSTALL_DIR="{tmp}/opt"
NRM_VER_FILE="{tmp}/log/version"
NRM_HOST="registry.example"
NRM_DOCKER_IMAGE="registry.example/notrainmeow"
NRM_DOCKER_NAME="notrainmeow"
NRM_VNC_PASSWD="change-me"
NRM_WEBUI_PORT=5099
NRM_VNC_PORT=6081
NRM_HTTP_PORT=3000
NRM_WS_PORT=3001
docker_is_installed() {{ return 0; }}
docker_daemon_ok() {{ return 0; }}
docker() {{ echo "DOCKER:$*"; return 0; }}
nrm_stop() {{ return 0; }}
nrm_docker_create_container() {{ echo "CREATE:$1"; return 0; }}
nrm_open_ports() {{ return 0; }}
nrm_latest_tag() {{ echo v0.15.0; }}
info() {{ echo "INFO:$*"; }}
error() {{ echo "ERROR:$*"; }}
warn() {{ echo "WARN:$*"; }}
mkdir -p "$NRM_INSTALL_DIR" "$(dirname "$NRM_VER_FILE")"
{extract_function("nrm_install_docker")}
nrm_install_docker
echo "VER:$(cat "$NRM_VER_FILE" 2>/dev/null || echo MISSING)"
"""
        out = run_bash(script)
        assert "DOCKER:pull registry.example/notrainmeow:0.15.0" in out, (
            f"应拉取官方版本 tag 0.15.0，实际输出:\n{out}"
        )
        assert "VER:0.15.0" in out, (
            f"版本文件应记录 0.15.0 供更新判断使用，实际输出:\n{out}"
        )


def test_docker_update_not_blocked_by_latest_marker() -> None:
    """旧版 Docker 用 latest 安装时，更新不能被 latest 字符串误判为最新。"""
    script = f"""
set -uo pipefail
nrm_get_mode() {{ echo docker; }}
nrm_latest_tag() {{ echo v0.15.0; }}
nrm_get_display_version() {{ echo latest; }}
snowluma_ver_ge() {{
    local a="${{1#v}}" b="${{2#v}}"
    [[ -z "$b" ]] && return 0
    [[ -z "$a" || "$a" == "latest" || "$a" == "unknown" || "$a" == "docker" ]] && return 0
    printf "%s\\n%s\\n" "$b" "$a" | sort -V | head -1 | grep -qx "$b"
}}
nrm_preflight_docker() {{ return 0; }}
nrm_preflight_native() {{ return 0; }}
nrm_launch_install() {{ if [[ "$1" == docker ]]; then echo "CALLED_DOCKER:$2"; else echo "CALLED_NATIVE:$2"; fi; }}
info() {{ echo "INFO:$*"; }}
error() {{ echo "ERROR:$*"; }}
{extract_function("nrm_do_update")}
nrm_do_update
"""
    out = run_bash(script)
    assert "CALLED_DOCKER:v0.15.0" in out, (
        f"latest 标记的 Docker 应触发更新，实际输出:\n{out}"
    )


def test_update_still_skips_when_already_current() -> None:
    """已是最新版本时不能重复重装（防止过度修复）。"""
    script = f"""
set -uo pipefail
nrm_get_mode() {{ echo native; }}
nrm_latest_tag() {{ echo v0.15.0; }}
nrm_get_display_version() {{ echo 0.15.0; }}
snowluma_ver_ge() {{
    local a="${{1#v}}" b="${{2#v}}"
    [[ -z "$b" ]] && return 0
    printf "%s\\n%s\\n" "$b" "$a" | sort -V | head -1 | grep -qx "$b"
}}
nrm_preflight_docker() {{ return 0; }}
nrm_preflight_native() {{ return 0; }}
nrm_launch_install() {{ if [[ "$1" == docker ]]; then echo "CALLED_DOCKER:$2"; else echo "CALLED_NATIVE:$2"; fi; }}
info() {{ echo "INFO:$*"; }}
error() {{ echo "ERROR:$*"; }}
{extract_function("nrm_do_update")}
nrm_do_update
"""
    out = run_bash(script)
    assert "CALLED_" not in out, (
        f"已是最新时不应重装，实际输出:\n{out}"
    )
    assert "INFO:已经是最新 v0.15.0" in out, (
        f"已是最新时应给出明确提示，实际输出:\n{out}"
    )


def main() -> None:
    cases = (
        test_api_primary_path_extracts_tag,
        test_fallback_tag_strips_asset_prefix,
        test_docker_install_defaults_to_release_tag,
        test_docker_update_not_blocked_by_latest_marker,
        test_update_still_skips_when_already_current,
    )
    for case in cases:
        try:
            case()
        except AssertionError as exc:
            raise AssertionError(f"[{case.__name__}] {exc}") from exc
    print(f"mk NotRainMeow version OK ({len(cases)} cases)")


if __name__ == "__main__":
    main()
