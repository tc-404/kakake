"""Docker 安装生命周期回归：状态可见 / 可中断 / 卸载清痕 / 源延迟原地显示。"""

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
GREEN='' YELLOW='' RED='' CYAN='' NC=''
LOG_DIR="$(mktemp -d)"
MK_TMP="$(mktemp -d)"
trap 'rm -rf "$LOG_DIR" "$MK_TMP"' EXIT
info() { echo "INFO:$*"; }
warn() { echo "WARN:$*"; }
error() { echo "ERROR:$*"; }
DOCKER_INSTALL_PID="${LOG_DIR}/docker-install.pid"
DOCKER_INSTALL_START="${LOG_DIR}/docker-install.start"
DOCKER_INSTALL_LOG="${LOG_DIR}/docker-install.log"
DOCKER_INSTALL_LABEL="${LOG_DIR}/docker-install.label"
"""

HEAD2 = """
set -uo pipefail
RED='' GREEN='' YELLOW='' NC=''
LOG_DIR="$(mktemp -d)"
MK_TMP="$(mktemp -d)"
trap 'rm -rf "$LOG_DIR" "$MK_TMP"' EXIT
DOCKER_INSTALL_PID="${LOG_DIR}/docker-install.pid"
DOCKER_INSTALL_START="${LOG_DIR}/docker-install.start"
DOCKER_INSTALL_LOG="${LOG_DIR}/docker-install.log"
DOCKER_INSTALL_LABEL="${LOG_DIR}/docker-install.label"
DOCKER_APT_SOURCE_FILE="${LOG_DIR}/docker.list"
DOCKER_APT_KEY_FILES="${LOG_DIR}/docker.asc ${LOG_DIR}/docker.gpg"
"""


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


def test_install_running_state() -> None:
    src = extract_function("docker_install_running")
    proc = run(HEAD + src + """
sleep 30 & alive=$!
echo $alive > "$DOCKER_INSTALL_PID"
docker_install_running && echo ALIVE || echo DEAD
kill $alive 2>/dev/null || true
echo 99999999 > "$DOCKER_INSTALL_PID"
docker_install_running && echo STALE_ALIVE || echo STALE_DEAD
rm -f "$DOCKER_INSTALL_PID"
docker_install_running && echo NONE_ALIVE || echo NONE_DEAD
""")
    assert "ALIVE" in proc.stdout and "STALE_DEAD" in proc.stdout and "NONE_DEAD" in proc.stdout, (
        f"安装状态判断错误: {proc.stdout!r} {proc.stderr!r}"
    )


def test_cancel_install() -> None:
    src = "\n".join(extract_function(n) for n in (
        "docker_install_running",
        "docker_install_clear_state",
        "docker_install_kill",
        "docker_install_cancel",
    ))
    proc = run(HEAD + src + """
sleep 5 & alive=$!
echo $alive > "$DOCKER_INSTALL_PID"
: > "$DOCKER_INSTALL_LOG"
: > "$DOCKER_INSTALL_START"
printf 'y\n' | docker_install_cancel
if kill -0 $alive 2>/dev/null; then echo STILL_ALIVE; else echo KILLED; fi
if [[ -f "$DOCKER_INSTALL_LOG" ]]; then echo LOG_LEFT; else echo LOG_GONE; fi
""")
    assert "KILLED" in proc.stdout, f"取消必须杀掉安装进程: {proc.stdout!r} {proc.stderr!r}"
    assert "LOG_GONE" in proc.stdout, f"取消应清理状态痕迹: {proc.stdout!r} {proc.stderr!r}"


def test_purge_install_traces() -> None:
    src = extract_function("docker_purge_install_traces")
    proc = run(HEAD2 + src + """
touch "$MK_TMP/get-docker.sh" "$DOCKER_INSTALL_LOG" "$DOCKER_INSTALL_PID" "$DOCKER_INSTALL_START" "$DOCKER_INSTALL_LABEL"
touch "$DOCKER_APT_SOURCE_FILE" "$LOG_DIR/docker.asc" "$LOG_DIR/docker.gpg"
docker_purge_install_traces
left=""
for f in "$MK_TMP/get-docker.sh" "$DOCKER_INSTALL_LOG" "$DOCKER_INSTALL_PID" "$DOCKER_INSTALL_START" "$DOCKER_INSTALL_LABEL" "$DOCKER_APT_SOURCE_FILE" "$LOG_DIR/docker.asc" "$LOG_DIR/docker.gpg"; do
    [[ -e "$f" ]] && left+="$f "
done
echo "LEFT:${left:-none}"
""")
    assert "LEFT:none" in proc.stdout, f"卸载必须抹除安装痕迹: {proc.stdout!r} {proc.stderr!r}"


def test_probe_row_uses_custom_index_base() -> None:
    src = extract_function("mk_probe_repaint_row")
    proc = run(HEAD + """
mk_mirror_latency_text() { printf '%s ms' "$1"; }
labels=(a b c d e f)
""" + src + """
MK_PROBE_INDEX_BASE=1
mk_probe_repaint_row labels 0 6 "123"
""")
    assert "[1] a" in proc.stdout, f"Docker 源编号必须从 1 开始原地回写: {proc.stdout!r} {proc.stderr!r}"


def test_source_probe_urls() -> None:
    src = extract_function("docker_source_probe_urls")
    proc = run(HEAD + src + """
mapfile -t urls < <(docker_source_probe_urls)
echo "COUNT:${#urls[@]}"
for u in "${urls[@]}"; do echo "URL:$u"; done
""")
    assert "COUNT:6" in proc.stdout, f"应给出 6 个探测地址: {proc.stdout!r} {proc.stderr!r}"
    assert any("get.docker.com" in line for line in proc.stdout.splitlines()), (
        f"官方脚本地址缺失: {proc.stdout!r}"
    )
    assert any("mirrors.aliyun.com" in line for line in proc.stdout.splitlines()), (
        f"阿里云地址缺失: {proc.stdout!r}"
    )


def main() -> None:
    cases = (
        test_install_running_state,
        test_cancel_install,
        test_purge_install_traces,
        test_probe_row_uses_custom_index_base,
        test_source_probe_urls,
    )
    for case in cases:
        try:
            case()
        except AssertionError as exc:
            raise AssertionError(f"[{case.__name__}] {exc}") from exc
    print(f"mk docker lifecycle OK ({len(cases)} cases)")


if __name__ == "__main__":
    main()
