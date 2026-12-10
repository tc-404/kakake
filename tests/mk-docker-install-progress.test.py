"""Docker 安装过程必须可见：耗时、日志路径、取消入口、失败详情。"""

from __future__ import annotations

import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
LINES = MK.read_text(encoding="utf-8", errors="replace").splitlines()

HEAD = """
set -uo pipefail
GREEN='' YELLOW='' RED='' NC=''
LOG_DIR="$(mktemp -d)"
trap 'rm -rf "$LOG_DIR"' EXIT
DOCKER_INSTALL_PID="${LOG_DIR}/docker-install.pid"
DOCKER_INSTALL_START="${LOG_DIR}/docker-install.start"
DOCKER_INSTALL_LOG="${LOG_DIR}/docker-install.log"
DOCKER_INSTALL_LABEL="${LOG_DIR}/docker-install.label"
info() { echo "INFO:$*"; }
warn() { echo "WARN:$*"; }
error() { echo "ERROR:$*"; }
"""

HEAD2 = """
set -uo pipefail
RED='' NC=''
error() { echo "ERROR:$*"; }
LOG_DIR="$(mktemp -d)"
trap 'rm -rf "$LOG_DIR"' EXIT
DOCKER_INSTALL_PID="${LOG_DIR}/docker-install.pid"
DOCKER_INSTALL_START="${LOG_DIR}/docker-install.start"
DOCKER_INSTALL_LOG="${LOG_DIR}/docker-install.log"
DOCKER_INSTALL_LABEL="${LOG_DIR}/docker-install.label"
info() { echo "INFO:$*"; }
warn() { echo "WARN:$*"; }
error() { echo "ERROR:$*"; }
"""


LIFECYCLE = (
    "docker_install_running",
    "docker_install_clear_state",
    "docker_install_kill",
    "docker_install_cancel",
    "docker_launch_install",
    "docker_install_watch",
    "docker_run_install_with_progress",
)


def lifecycle_src() -> str:
    return "\n".join(extract_function(name) for name in LIFECYCLE)


def extract_function(name: str) -> str:
    pattern = re.compile(r"^" + re.escape(name) + r"\s*\(\)\s*\{")
    for i, line in enumerate(LINES):
        if pattern.match(line):
            chunk = [line]
            for j in range(i + 1, len(LINES)):
                chunk.append(LINES[j])
                if LINES[j] == "}":
                    return "\n".join(chunk)
            raise AssertionError(f"函数 {name} 未闭合")
    raise AssertionError(f"找不到函数 {name}")


def run(script: str) -> subprocess.CompletedProcess[str]:
    with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False, encoding="utf-8") as fh:
        fh.write(script)
        path = fh.name
    try:
        return subprocess.run(["bash", path], capture_output=True, text=True, timeout=25)
    finally:
        Path(path).unlink(missing_ok=True)


def test_progress_and_log_visible() -> None:
    src = lifecycle_src()
    proc = run(HEAD + src + """
ok_cmd() { echo "step-one"; sleep 2; echo "step-two"; }
docker_run_install_with_progress "安装 Docker" ok_cmd
echo "RC:$?"
""")
    assert "INFO:安装 Docker" in proc.stdout, f"缺少任务提示: {proc.stdout!r} {proc.stderr!r}"
    assert "Ctrl+C" in proc.stdout, f"缺少取消说明: {proc.stdout!r} {proc.stderr!r}"
    assert "docker-install.log" in proc.stdout, f"缺少日志路径: {proc.stdout!r} {proc.stderr!r}"
    assert "step-two" in proc.stdout, f"未显示安装输出: {proc.stdout!r} {proc.stderr!r}"
    assert "RC:0" in proc.stdout, f"成功应返回 0: {proc.stdout!r} {proc.stderr!r}"


def test_failure_shows_log_tail() -> None:
    src = lifecycle_src()
    proc = run(HEAD2 + src + """
bad_cmd() { echo "FATAL_MARKER"; return 7; }
docker_run_install_with_progress "安装 Docker" bad_cmd
echo "RC:$?"
""")
    assert "FATAL_MARKER" in proc.stdout, f"失败必须显示日志内容: {proc.stdout!r} {proc.stderr!r}"
    assert "RC:1" in proc.stdout, f"失败应返回 1: {proc.stdout!r} {proc.stderr!r}"


def main() -> None:
    for case in (test_progress_and_log_visible, test_failure_shows_log_tail):
        try:
            case()
        except AssertionError as exc:
            raise AssertionError(f"[{case.__name__}] {exc}") from exc
    print("mk docker install progress OK (2 cases)")


if __name__ == "__main__":
    main()
