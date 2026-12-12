"""NotRainMeow 安装可见性 / 后台状态回归测试。

复现缺陷：
1) error() 只写 stderr，非 PTY 会话里失败原因完全看不到；
2) 安装方式选择遇到 EOF/非法输入时静默返回，看起来像“选完直接关菜单”；
3) NRM 安装没有后台 pid / 日志 / 进度 / 取消状态，跟宝塔不是一个待遇。
"""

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
BOLD='' CYAN='' NC='' YELLOW='' RED='' GREEN=''
LOG_DIR="$(mktemp -d)"
trap 'rm -rf "$LOG_DIR"' EXIT
NRM_INSTALL_PID="${LOG_DIR}/notrainmeow.install.pid"
NRM_INSTALL_LOG="${LOG_DIR}/notrainmeow-install.log"
NRM_INSTALL_START="${LOG_DIR}/notrainmeow.install.start"
NRM_INSTALL_TAG_FILE="${LOG_DIR}/notrainmeow.install.version"
NRM_INSTALL_MODE_FILE="${LOG_DIR}/notrainmeow.install.mode"
title() { :; }
show_nav_hint() { :; }
info() { echo "$*"; }
warn() { echo "$*"; }
error() { echo "$*"; }
press_enter() { :; }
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


def run(script: str, stdin_data: str = "") -> subprocess.CompletedProcess[str]:
    # 走临时文件而不是 bash -c：长脚本 + 中文在 Windows/MSYS 的 argv 转换里会被截断。
    with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False, encoding="utf-8") as fh:
        fh.write(script)
        path = fh.name
    try:
        return subprocess.run(
            ["bash", path],
            input=stdin_data,
            capture_output=True,
            text=True,
            timeout=20,
        )
    finally:
        Path(path).unlink(missing_ok=True)


def test_error_is_visible_on_stdout() -> None:
    """失败原因必须出现在 stdout，不能只写 stderr。"""
    src = extract_function("error")
    proc = run("""
BOLD='' CYAN='' NC='' YELLOW='' RED='' GREEN=''
""" + src + '\nerror "boom-visible"\n')
    assert "boom-visible" in proc.stdout, (
        f"error 必须让用户看到，stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )


def test_read_prompt_is_visible_on_stdout() -> None:
    """read -p 的提示必须走 stdout，否则用户只看到空行以为卡住。"""
    src = extract_function("read")
    proc = run(src + """
v=""
read -r -p "请输入序号: " v <<< "7"
echo "GOT:$v"
""")
    assert "请输入序号:" in proc.stdout, (
        f"提示必须出现在 stdout，stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )
    assert "GOT:7" in proc.stdout, f"read 读取值错误: {proc.stdout!r} {proc.stderr!r}"


def test_mode_select_eof_is_not_silent() -> None:
    """选择安装方式遇到 EOF 时，nrm_do_install 必须给出可见提示。"""
    src = (
        extract_function("menu_notrainmeow_select_mode")
        + "\n"
        + extract_function("nrm_do_install")
    )
    proc = run(HEAD + src + """
read_choice() { local -n v="$1"; v=0; return 1; }
nrm_do_install
echo "MODE:${NRM_INSTALL_MODE:-empty}"
""")
    assert ("取消" in proc.stdout or "失败" in proc.stdout or "ERROR" in proc.stdout), (
        f"EOF 不该静默返回，stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )


def test_install_running_state() -> None:
    """安装状态由 pid 文件决定：无 pid 为假，活 pid 为真，死 pid 为假。"""
    src = extract_function("nrm_install_running")
    probe = r"""
sleep 30 & alive=$!
echo $alive > "$NRM_INSTALL_PID"
nrm_install_running && echo ALIVE || echo DEAD
kill $alive 2>/dev/null || true
printf '99999999' > "$NRM_INSTALL_PID"
nrm_install_running && echo STALE_ALIVE || echo STALE_DEAD
rm -f "$NRM_INSTALL_PID"
nrm_install_running && echo NONE_ALIVE || echo NONE_DEAD
"""
    proc = run(HEAD + src + probe)
    assert "ALIVE" in proc.stdout and "STALE_DEAD" in proc.stdout and "NONE_DEAD" in proc.stdout, (
        f"安装状态判断错误，stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )


def test_install_progress_detection() -> None:
    """安装日志里的步骤标记必须解析成等价的进度和阶段。"""
    src = extract_function("nrm_detect_install_progress")
    probe = r"""
r1="$(nrm_detect_install_progress '[NRM-STEP] 4/6 拉取镜像')"
r2="$(nrm_detect_install_progress '[MK-EXIT] 0')"
r3="$(nrm_detect_install_progress '[MK-EXIT] 1')"
echo "R1:${r1:-empty}"
echo "R2:${r2:-empty}"
echo "R3:${r3:-empty}"
"""
    proc = run(HEAD + src + probe)
    assert "R1:running|" in proc.stdout, f"进行中状态识别失败: {proc.stdout!r}"
    assert "R2:done" in proc.stdout, f"成功状态识别失败: {proc.stdout!r}"
    assert "R3:failed" in proc.stdout, f"失败状态识别失败: {proc.stdout!r}"


def test_status_shows_install_in_progress() -> None:
    """安装中查看状态必须明确显示“正在安装”，而不是空白。"""
    src = extract_function("nrm_install_running") + "\n" + extract_function("nrm_show_status")
    probe = """
sleep 30 & alive=$!
echo $alive > "$NRM_INSTALL_PID"
nrm_get_mode() { echo ""; }
nrm_get_display_version() { echo "未安装"; }
NRM_WEBUI_PORT=5099
NRM_VNC_PORT=6081
GREEN='' YELLOW='' NC=''
nrm_show_status
kill $alive 2>/dev/null || true
"""
    proc = run(HEAD + src + probe)
    assert "安装中" in proc.stdout, (
        f"安装中状态必须可见，stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )


def test_background_install_lifecycle() -> None:
    """选完安装方式后必须真的起后台任务、显示进度、结束后清状态。"""
    names = (
        "nrm_install_running",
        "nrm_install_clear_state",
        "nrm_install_step",
        "nrm_install_collect_logs",
        "nrm_detect_install_progress",
        "nrm_install_make_bar",
        "nrm_install_panel_up",
        "nrm_install_draw_panel",
        "nrm_watch_install",
        "nrm_launch_install",
        "menu_notrainmeow_select_mode",
        "nrm_do_install",
    )
    src = "\n".join(extract_function(name) for name in names)
    stubs = """
MK_CLEAR_LINE=''
title() { :; }
show_nav_hint() { :; }
read_choice() { local -n v="$1"; v=2; return 0; }
nrm_preflight_docker() { :; }
nrm_latest_tag() { echo 0.15.0; }
nrm_install_docker() {
    sleep 2
    nrm_install_step 1 6 "解析版本"
    nrm_install_step 4 6 "拉取镜像"
    nrm_install_step 6 6 "完成"
    echo "[MK-EXIT] 0"
}
"""
    # HEAD 里已经定义了 info/warn/error/title 等，这里覆盖需要的行为
    script = src + stubs + """
rm -f "$NRM_INSTALL_PID" "$NRM_INSTALL_LOG" "$NRM_INSTALL_START"
nrm_do_install
if nrm_install_running; then echo "FINAL:RUNNING"; else echo "FINAL:DONE"; fi
"""
    proc = run(HEAD + script)
    assert "后台启动" in proc.stdout, f"没有可见的后台启动提示: {proc.stdout!r} {proc.stderr!r}"
    assert "安装进度" in proc.stdout, f"没有进度面板: {proc.stdout!r} {proc.stderr!r}"
    assert "FINAL:DONE" in proc.stdout, f"任务结束后状态未清理: {proc.stdout!r} {proc.stderr!r}"


def test_watch_waits_for_exit_marker_and_clears_state() -> None:
    """进度先到 100% 但退出标记延迟时，必须等到 [MK-EXIT] 并清理状态。"""
    names = (
        "nrm_install_running",
        "nrm_install_clear_state",
        "nrm_install_collect_logs",
        "nrm_detect_install_progress",
        "nrm_install_make_bar",
        "nrm_install_panel_up",
        "nrm_install_draw_panel",
        "nrm_install_pull_status",
        "nrm_watch_install",
    )
    src = "\n".join(extract_function(n) for n in names)
    proc = run(HEAD + src + """
NRM_PANEL_LINES=10
: > "$NRM_INSTALL_LOG"
date +%s > "$NRM_INSTALL_START"
(
    sleep 0.3
    echo '[NRM-STEP] 6/6 保存凭据' >> "$NRM_INSTALL_LOG"
    sleep 2
    echo '[MK-EXIT] 0' >> "$NRM_INSTALL_LOG"
) &
echo $! > "$NRM_INSTALL_PID"
nrm_watch_install
if [[ -f "$NRM_INSTALL_PID" ]]; then echo STATE_LEFT; else echo STATE_CLEAR; fi
""")
    assert "安装完成" in proc.stdout, (
        f"延迟退出标记也应判定完成: {proc.stdout!r} {proc.stderr!r}"
    )
    assert "STATE_CLEAR" in proc.stdout, (
        f"完成后必须清理状态，菜单才不会卡在'后台安装中': {proc.stdout!r}"
    )


def test_panel_up_clears_exact_line_count() -> None:
    """面板刷新必须按真实行数清屏，否则非 TTY 会堆叠横线。"""
    src = extract_function("nrm_install_panel_up")
    proc = run(src + """
NRM_PANEL_LINES=10
MK_CLEAR_LINE='X'
nrm_install_panel_up | wc -c
""")
    assert proc.stdout.strip() == "10", (
        f"清屏行数必须等于面板行数，got={proc.stdout!r} stderr={proc.stderr!r}"
    )


def test_pull_status_extracts_download_progress() -> None:
    """docker pull 的下载行必须解析成字节数和可读速度。"""
    src = extract_function("nrm_install_pull_status")
    probe = r"""
log1='abc123: Downloading [=====>   ]  10.00MB/50.00MB'
log2='abc123: Downloading [=========> ]  20.00MB/50.00MB'
now=1000000
r1="$(nrm_install_pull_status "$log1" 0 0 "$now")"
echo "R1:$r1"
bytes="$(printf '%s' "$r1" | cut -d'|' -f1)"
r2="$(nrm_install_pull_status "$log2" "$bytes" "$now" "$((now+5))")"
echo "R2:$r2"
"""
    proc = run(src + probe)
    assert "R1:10485760|" in proc.stdout, f"下载字节解析错误: {proc.stdout!r} {proc.stderr!r}"
    assert "Downloading" in proc.stdout, f"下载行没带出来: {proc.stdout!r}"
    assert "MB/s" in proc.stdout, f"速度没算出来: {proc.stdout!r} {proc.stderr!r}"


def test_pull_status_falls_back_to_curl_percent() -> None:
    """原生 zip 用 curl 下载，日志里的百分比也要带出来。"""
    src = extract_function("nrm_install_pull_status")
    proc = run(src + r"""
r="$(nrm_install_pull_status '#####                    45.2%' 0 0 1000000)"
echo "R:$r"
""")
    assert "45.2%" in proc.stdout, f"curl 百分比没带出来: {proc.stdout!r} {proc.stderr!r}"


def test_non_tty_progress_has_no_stacked_rules() -> None:
    """非 TTY 下进度必须单行回写，不能反复画整块面板堆横线。"""
    names = (
        "nrm_install_running",
        "nrm_install_clear_state",
        "nrm_install_step",
        "nrm_install_collect_logs",
        "nrm_detect_install_progress",
        "nrm_install_make_bar",
        "nrm_install_panel_up",
        "nrm_install_draw_panel",
        "nrm_install_pull_status",
        "nrm_watch_install",
        "nrm_launch_install",
        "menu_notrainmeow_select_mode",
        "nrm_do_install",
    )
    src = "\n".join(extract_function(name) for name in names)
    stubs = """
MK_CLEAR_LINE=''
title() { :; }
show_nav_hint() { :; }
read_choice() { local -n v="$1"; v=2; return 0; }
nrm_preflight_docker() { :; }
nrm_latest_tag() { echo 0.15.0; }
nrm_install_docker() {
    sleep 2
    nrm_install_step 1 6 "解析版本"
    nrm_install_step 4 6 "拉取镜像"
    nrm_install_step 6 6 "完成"
    echo "[MK-EXIT] 0"
}
"""
    proc = run(HEAD + src + stubs + """
rm -f "$NRM_INSTALL_PID" "$NRM_INSTALL_LOG" "$NRM_INSTALL_START"
nrm_do_install
""")
    rules = proc.stdout.count("--------------------------------------")
    assert rules <= 1, (
        f"非 TTY 不该堆分隔线，got {rules}: {proc.stdout!r} {proc.stderr!r}"
    )
    assert "安装进度" in proc.stdout, (
        f"非 TTY 仍要能看出安装进度: {proc.stdout!r} {proc.stderr!r}"
    )


def main() -> None:
    cases = (
        test_error_is_visible_on_stdout,
        test_read_prompt_is_visible_on_stdout,
        test_mode_select_eof_is_not_silent,
        test_install_running_state,
        test_install_progress_detection,
        test_status_shows_install_in_progress,
        test_background_install_lifecycle,
        test_watch_waits_for_exit_marker_and_clears_state,
        test_panel_up_clears_exact_line_count,
        test_pull_status_extracts_download_progress,
        test_pull_status_falls_back_to_curl_percent,
        test_non_tty_progress_has_no_stacked_rules,
    )
    for case in cases:
        try:
            case()
        except AssertionError as exc:
            raise AssertionError(f"[{case.__name__}] {exc}") from exc
    print(f"mk NRM install visibility OK ({len(cases)} cases)")


if __name__ == "__main__":
    main()
