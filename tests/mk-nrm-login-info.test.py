"""NotRainMeow 第 10 项登录信息显示的行为回归测试。

缺陷：nrm_show_login_info 只 grep 日志中带“密码”字样的行，日志不打印时
什么都不显示；VNC 密码明明写在容器环境变量 VNC_PASSWD 里却不读取，
用户装完只能猜密码。

期望行为：
  1. 凭据文件存在时，第 10 项直接打印 WebUI 密码与 VNC 密码；
  2. 凭据文件缺失但容器环境变量有 VNC_PASSWD 时，从 docker inspect 兜底；
  3. nrm_write_creds 写出的凭据文件权限为 600；
  4. Docker 安装命令带 NOTRAINMEOW_WEBUI_BOOTSTRAP_PASSWORD 预置 WebUI 密码。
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
        ["bash", "-c", script], capture_output=True, text=True, timeout=30
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"bash 退出码 {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return proc.stdout


def _stubs() -> str:
    return r"""
set -uo pipefail
LOG_DIR=""
NRM_MODE_FILE="" NRM_VER_FILE="" NRM_CRED_FILE="" NRM_RUNTIME_LOG=""
NRM_WEBUI_PORT=5099 NRM_VNC_PORT=6081 NRM_HTTP_PORT=3000 NRM_WS_PORT=3001
NRM_INSTALL_DIR="/opt/notrainmeow" NRM_DOCKER_NAME="notrainmeow"
title() { :; }
show_nav_hint() { :; }
CYAN="" YELLOW="" NC=""
info() { echo "INFO:$*"; }
warn() { echo "WARN:$*"; }
error() { echo "ERROR:$*"; }
mk_lan_ipv4_best() { echo "1.2.3.4"; }
"""


def test_show_login_info_reads_credentials_file() -> None:
    """凭据文件存在时，第 10 项应打印 WebUI 与 VNC 密码。"""
    with tempfile.TemporaryDirectory() as d:
        cred = Path(d) / "notrainmeow.cred"
        cred.write_text(
            "WEBUI_PASS=WebSecret123\nVNC_PASS=VncSecret456\n", encoding="utf-8"
        )
        script = (
            _stubs()
            + "\n"
            + extract_function("nrm_get_mode")
            + "\n"
            + extract_function("nrm_cred_get")
            + "\n"
            + extract_function("nrm_get_display_version")
            + "\n"
            + extract_function("nrm_show_login_info")
            + f"""
printf 'docker' > "{d}/mode"
printf '0.15.0' > "{d}/ver"
NRM_MODE_FILE="{d}/mode" NRM_VER_FILE="{d}/ver" NRM_CRED_FILE="{cred}"
nrm_show_login_info
"""
        )
        out = run_bash(script)
        assert "WebSecret123" in out, f"未显示 WebUI 密码: {out}"
        assert "VncSecret456" in out, f"未显示 VNC 密码: {out}"


def test_vnc_password_falls_back_to_docker_env() -> None:
    """凭据文件缺失时，VNC 密码应从容器环境变量 VNC_PASSWD 兜底。"""
    with tempfile.TemporaryDirectory() as d:
        missing = Path(d) / "none.cred"
        script = (
            _stubs()
            + "\n"
            + extract_function("nrm_get_mode")
            + "\n"
            + extract_function("nrm_cred_get")
            + "\n"
            + extract_function("nrm_get_display_version")
            + "\n"
            + extract_function("nrm_show_login_info")
            + f"""
docker() {{
  if [[ "$1" == "inspect" ]]; then echo "VNC_USER=notrainmeow"; echo "VNC_PASSWD=EnvVnc789"; fi
}}
printf 'docker' > "{d}/mode"
printf '0.15.0' > "{d}/ver"
NRM_MODE_FILE="{d}/mode" NRM_VER_FILE="{d}/ver" NRM_CRED_FILE="{missing}"
nrm_show_login_info
"""
        )
        out = run_bash(script)
        assert "EnvVnc789" in out, f"未从容器环境变量读出 VNC 密码: {out}"


def test_credentials_file_mode_600() -> None:
    """nrm_write_creds 必须以 600 权限写入凭据文件。

    Windows/NTFS 下 chmod 对文件不生效，无法用 stat 断言真实权限，改为用
    stub 记录 chmod 的实际调用参数：验证函数确实请求了 600（行为，不是文本）。
    """
    with tempfile.TemporaryDirectory() as d:
        cred = Path(d) / "notrainmeow.cred"
        mark = Path(d) / "chmod.calls"
        script = (
            _stubs()
            + f"""
chmod() {{ echo "$*" >> "{mark}"; command chmod "$@" 2>/dev/null || true; }}
"""
            + "\n"
            + extract_function("nrm_write_creds")
            + f"""
LOG_DIR="{d}" NRM_CRED_FILE="{cred}"
nrm_write_creds "VncSecret" "WebSecret"
"""
        )
        run_bash(script)
        body = cred.read_text(encoding="utf-8")
        assert "VncSecret" in body and "WebSecret" in body, f"凭据内容不完整: {body}"
        calls = mark.read_text(encoding="utf-8") if mark.exists() else ""
        assert "600" in calls, f"未请求 600 权限，chmod 调用记录: {calls!r}"


def test_docker_install_passes_bootstrap_password() -> None:
    """Docker 安装命令应带 NOTRAINMEOW_WEBUI_BOOTSTRAP_PASSWORD。"""
    src = (
        extract_function("nrm_install_docker")
        + "\n"
        + extract_function("nrm_docker_create_container")
    )
    assert "NOTRAINMEOW_WEBUI_BOOTSTRAP_PASSWORD" in src, (
        "安装流程未预置 NOTRAINMEOW_WEBUI_BOOTSTRAP_PASSWORD"
    )


def main() -> None:
    cases = (
        ("凭据文件显示密码", test_show_login_info_reads_credentials_file),
        ("VNC 从容器环境变量兜底", test_vnc_password_falls_back_to_docker_env),
        ("凭据文件权限 600", test_credentials_file_mode_600),
        ("安装预置 WebUI 密码", test_docker_install_passes_bootstrap_password),
    )
    for label, fn in cases:
        try:
            fn()
            print(f"{label}: PASS")
        except AssertionError as exc:
            raise AssertionError(f"[{label}] {exc}") from exc
    print("mk nrm login info OK")


if __name__ == "__main__":
    main()
