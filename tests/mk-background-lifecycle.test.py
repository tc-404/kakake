"""mk 后台启动生命周期回归：会话隔离 / 实例归属 / PID 复用 / Ctrl+C 语义。

用 python3 直接运行，不依赖 pytest。测试对象是从 mk 里抽出的真实函数，
断言的是进程运行后的可观察行为，不是文件里有没有某段文本。
"""

from __future__ import annotations

import os
import re
import signal
import subprocess
import tempfile
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
LINES = MK.read_text(encoding="utf-8", errors="replace").splitlines()

HEAD = """
set -uo pipefail
LOG_DIR="$(mktemp -d)"
MK_TMP="${LOG_DIR}/tmp"; mkdir -p "$MK_TMP"
trap 'rm -rf "$LOG_DIR"' EXIT
info()  { printf 'INFO:%s\\n' "$*"; }
warn()  { printf 'WARN:%s\\n' "$*"; }
error() { printf 'ERROR:%s\\n' "$*"; }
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
    raise AssertionError(f"函数 {name} 不存在")


def run_bash(script: str, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False, encoding="utf-8") as fh:
        fh.write(script)
        path = fh.name
    os.chmod(path, 0o755)
    try:
        return subprocess.run(["bash", path], capture_output=True, text=True, timeout=timeout)
    finally:
        Path(path).unlink(missing_ok=True)


def kill_pid_quietly(pid: int) -> None:
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def kill_group_quietly(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def test_detached_spawn_uses_session_leader_pid() -> None:
    """后台任务必须自成会话，PID 文件写的就是会话组长，父脚本退出后仍活着。"""
    src = extract_function("mk_run_bg")
    proc = run_bash(HEAD + src + """
mk_run_bg "$LOG_DIR/bg.pid" "$LOG_DIR/bg.log" bash -c 'sleep 20'
printf 'PID=%s\\n' "$(cat "$LOG_DIR/bg.pid" 2>/dev/null || true)"
""")
    match = re.search(r"^PID=(\d+)$", proc.stdout, re.M)
    assert match, f"没拿到后台 PID: {proc.stdout!r} {proc.stderr!r}"
    pid = int(match.group(1))
    try:
        time.sleep(0.4)
        stat_path = Path(f"/proc/{pid}/stat")
        assert stat_path.exists(), f"父脚本退出后后台进程没了: pid={pid}"
        pgid = int(stat_path.read_text().split()[4])
        assert pgid == pid, f"PID 不是会话组长，无法按组收尾: pid={pid} pgid={pgid}"
    finally:
        kill_group_quietly(pid)


def test_pid_token_check_rejects_reuse() -> None:
    """PID 活着不等于就是我们要找的进程，argv 必须匹配预期 token。"""
    src = extract_function("mk_pid_running_with_token")
    proc = run_bash(HEAD + src + """
sleep 30 & plain=$!
mk_pid_running_with_token "$plain" "main.mjs" && echo RIGHT1 || echo WRONG1
kill "$plain" 2>/dev/null || true
wait "$plain" 2>/dev/null || true
bash -c 'exec -a fake-main.mjs sleep 30' & tagged=$!
sleep 0.2
mk_pid_running_with_token "$tagged" "main.mjs" && echo RIGHT2 || echo WRONG2
kill "$tagged" 2>/dev/null || true
wait "$tagged" 2>/dev/null || true
""")
    assert "WRONG1" in proc.stdout, f"普通 PID 被误认成目标进程: {proc.stdout!r} {proc.stderr!r}"
    assert "RIGHT2" in proc.stdout, f"带目标 argv 的进程没被认出: {proc.stdout!r} {proc.stderr!r}"


def test_qq_instance_filter_isolates_napcat_and_snowluma() -> None:
    """两个 QQ 实例必须按 MK_QQ_INSTANCE 隔离，不能互相被对方的管理逻辑扫到。"""
    src = "\n".join(extract_function(n) for n in ("mk_proc_instance", "mk_pids_with_instance"))
    proc = run_bash(HEAD + src + """
MK_QQ_INSTANCE=snowluma sleep 20 & snow=$!
MK_QQ_INSTANCE=napcat    sleep 20 & nap=$!
sleep 0.2
mk_pids_with_instance napcat    > "$LOG_DIR/napcat.pids"
mk_pids_with_instance snowluma  > "$LOG_DIR/snowluma.pids"
grep -qx "$nap" "$LOG_DIR/napcat.pids"   && echo GOT_NAP   || echo NO_NAP
grep -qx "$snow" "$LOG_DIR/napcat.pids"  && echo LEAK_SNOW || echo NO_SNOW
grep -qx "$snow" "$LOG_DIR/snowluma.pids" && echo GOT_SNOW  || echo NO_SNOW
kill "$nap" "$snow" 2>/dev/null || true
wait "$nap" 2>/dev/null || true
wait "$snow" 2>/dev/null || true
""")
    assert "GOT_NAP" in proc.stdout, f"napcat 实例没被识别: {proc.stdout!r} {proc.stderr!r}"
    assert "NO_SNOW" in proc.stdout, f"snowluma 实例被 napcat 误扫到: {proc.stdout!r} {proc.stderr!r}"
    assert "GOT_SNOW" in proc.stdout, f"snowluma 实例没被识别: {proc.stdout!r} {proc.stderr!r}"


def test_install_watch_ctrl_c_keeps_background_install() -> None:
    """安装进度监听收到 Ctrl+C 只退监听，不能把后台安装一起干掉。"""
    src = extract_function("docker_install_watch")
    stub = """
DOCKER_INSTALL_PID="${LOG_DIR}/install.pid"
DOCKER_INSTALL_LOG="${LOG_DIR}/install.log"
DOCKER_INSTALL_START="${LOG_DIR}/install.start"
DOCKER_INSTALL_LABEL="fake-install"
: > "$DOCKER_INSTALL_LOG"; date +%s > "$DOCKER_INSTALL_START"
docker_install_running() {
    [[ -f "$DOCKER_INSTALL_PID" ]] || return 1
    local p; p="$(cat "$DOCKER_INSTALL_PID" 2>/dev/null || true)"
    [[ -n "$p" ]] && kill -0 "$p" 2>/dev/null
}
docker_install_clear_state() { rm -f "$DOCKER_INSTALL_PID" "$DOCKER_INSTALL_START"; }
docker_install_kill() { kill "$1" 2>/dev/null || true; }
"""
    proc = run_bash(HEAD + stub + src + """
sleep 20 & install_pid=$!
echo "$install_pid" > "$DOCKER_INSTALL_PID"
( sleep 1; kill -INT $$ 2>/dev/null || true ) & helper=$!
docker_install_watch > "$LOG_DIR/watch.out" 2>&1 || true
wait "$helper" 2>/dev/null || true
if kill -0 "$install_pid" 2>/dev/null; then echo INSTALL_ALIVE; else echo INSTALL_DEAD; fi
[[ -f "$DOCKER_INSTALL_PID" ]] && echo STATE_KEPT || echo STATE_GONE
kill "$install_pid" 2>/dev/null || true
""", timeout=40)
    assert "INSTALL_ALIVE" in proc.stdout, f"Ctrl+C 把安装任务杀了: {proc.stdout!r} {proc.stderr!r}"
    assert "STATE_KEPT" in proc.stdout, f"Ctrl+C 把任务状态清掉了: {proc.stdout!r} {proc.stderr!r}"


def test_napcat_stop_does_not_kill_snowluma_qq() -> None:
    """停 NapCat 只能结束带 napcat 标记的 QQ，不能误杀 SnowLuma 的 QQ。"""
    src = extract_function("napcat_stop")
    helper_src = "\n".join(
        extract_function(n)
        for n in ("mk_proc_instance", "mk_pids_with_instance", "mk_stop_instance")
    )
    stub = """
NAPCAT_PID_FILE="${LOG_DIR}/napcat.pid"
NAPCAT_LOG="${LOG_DIR}/napcat.log"
NAPCAT_QQ_BIN="/opt/QQ/qq"
napcat_docker_has_any() { return 1; }
napcat_detect_paths() { NAPCAT_QQ_BIN="/opt/QQ/qq"; return 0; }
napcat_is_running() { return 1; }
"""
    proc = run_bash(HEAD + stub + helper_src + "\n" + src + """
MK_QQ_INSTANCE=napcat   bash -c 'exec -a /opt/QQ/qq sleep 20' & nap=$!
MK_QQ_INSTANCE=snowluma bash -c 'exec -a /opt/QQ/qq sleep 20' & snow=$!
sleep 0.3
echo "$nap" > "$NAPCAT_PID_FILE"
napcat_stop > "$LOG_DIR/stop.out" 2>&1 || true
sleep 0.5
if kill -0 "$nap" 2>/dev/null; then echo NAP_ALIVE; else echo NAP_DEAD; fi
if kill -0 "$snow" 2>/dev/null; then echo SNOW_ALIVE; else echo SNOW_DEAD; fi
kill "$nap" "$snow" 2>/dev/null || true
""", timeout=40)
    assert "NAP_DEAD" in proc.stdout, f"NapCat 自己的 QQ 没停掉: {proc.stdout!r} {proc.stderr!r}"
    assert "SNOW_ALIVE" in proc.stdout, f"停 NapCat 误杀了 SnowLuma QQ: {proc.stdout!r} {proc.stderr!r}"


def test_install_launch_full_lifecycle() -> None:
    """完整安装任务：拉起、写日志、正常结束、清状态，全程不依赖交互菜单。"""
    names = (
        "mk_run_bg",
        "mk_pid_running_with_token",
        "docker_install_running",
        "docker_install_clear_state",
        "docker_install_kill",
        "docker_install_watch",
        "docker_launch_install",
    )
    src = "\n".join(extract_function(n) for n in names)
    stub = """
DOCKER_INSTALL_PID="${LOG_DIR}/install.pid"
DOCKER_INSTALL_LOG="${LOG_DIR}/install.log"
DOCKER_INSTALL_START="${LOG_DIR}/install.start"
DOCKER_INSTALL_LABEL="${LOG_DIR}/install.label"
"""
    proc = run_bash(HEAD + stub + "\n" + src + """
export MKI_OUT="$LOG_DIR/worker.done"
docker_launch_install "fake-install" bash -c 'touch "$MKI_OUT"; echo WORKER_DONE; sleep 1'
[[ -f "$MKI_OUT" ]] && echo WORKER_RAN || echo WORKER_MISSING
[[ ! -f "$DOCKER_INSTALL_PID" ]] && echo STATE_CLEARED || echo STATE_LEFT
""", timeout=60)
    for token in ("[DOCKER-START]", "WORKER_DONE", "[DOCKER-EXIT] 0"):
        assert token in proc.stdout, f"{token} 没出现在监听输出里: {proc.stdout!r} {proc.stderr!r}"
    for token in ("WORKER_RAN", "STATE_CLEARED"):
        assert token in proc.stdout, f"{token} 缺失: {proc.stdout!r} {proc.stderr!r}"


def main() -> None:
    tests = [
        test_detached_spawn_uses_session_leader_pid,
        test_pid_token_check_rejects_reuse,
        test_qq_instance_filter_isolates_napcat_and_snowluma,
        test_install_watch_ctrl_c_keeps_background_install,
        test_napcat_stop_does_not_kill_snowluma_qq,
        test_install_launch_full_lifecycle,
    ]
    failed = 0
    for fn in tests:
        try:
            fn()
            print(f"PASS {fn.__name__}")
        except Exception:
            failed += 1
            print(f"FAIL {fn.__name__}")
            print(traceback.format_exc())
    print(f"RESULT {len(tests) - failed}/{len(tests)} passed")
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
