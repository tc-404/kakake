"""read_choice 在非 TTY / 管道输入下的行为回归测试。

复现缺陷：用 [[ -r /dev/tty ]] 判断，在无控制终端的 SSH exec 会话里
-r 返回真但实际打开失败，导致读不到管道输入并死循环刷屏。
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
LINES = MK.read_text(encoding="utf-8", errors="replace").splitlines()


def extract_function(name: str) -> str:
    """按行定位函数：从函数声明行到下一行顶格的 }。"""
    pattern = re.compile(r"^" + re.escape(name) + r"\s*\(\)\s*\{")
    for i, line in enumerate(LINES):
        if pattern.match(line):
            chunk: list[str] = [line]
            for j in range(i + 1, len(LINES)):
                chunk.append(LINES[j])
                if LINES[j] == "}":
                    return "\n".join(chunk)
            raise AssertionError(f"函数 {name} 未闭合")
    raise AssertionError(f"找不到函数 {name}")


def run_with_pipe(script: str, stdin_data: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", "-c", script],
        input=stdin_data,
        capture_output=True,
        text=True,
        timeout=15,
    )


HARNESS_HEAD = """
set -uo pipefail
BOLD='' CYAN='' NC='' YELLOW=''
normalize_choice() { printf '%s' "$1"; }
"""


def test_pipe_input_is_read_when_no_tty() -> None:
    """无 TTY 时应从 stdin 读取管道输入，而不是尝试 /dev/tty。"""
    script = HARNESS_HEAD + extract_function("read_choice") + """
val=""
read_choice val "选择"
echo "GOT:$val"
"""
    proc = run_with_pipe(script, "2\n")
    assert "GOT:2" in proc.stdout, (
        f"管道输入 2 应被读到，实际 stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )


def test_eof_does_not_loop_forever() -> None:
    """stdin 到达 EOF 时应返回退出值，不能死循环。"""
    script = HARNESS_HEAD + extract_function("read_choice") + """
val=""
read_choice val "选择"
rc=$?
echo "GOT:$val RC:$rc"
"""
    proc = run_with_pipe(script, "")
    assert "RC:1" in proc.stdout or "RC:2" in proc.stdout, (
        f"EOF 应返回非零退出码，实际 stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )


def main() -> None:
    cases = (test_pipe_input_is_read_when_no_tty, test_eof_does_not_loop_forever)
    for case in cases:
        try:
            case()
        except AssertionError as exc:
            raise AssertionError(f"[{case.__name__}] {exc}") from exc
    print(f"mk read_choice OK ({len(cases)} cases)")


if __name__ == "__main__":
    main()
