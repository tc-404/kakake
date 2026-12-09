#!/usr/bin/env python3
"""Regression test for mk main-menu category grouping and direct routing.

Runs the real menu_main() function with stubbed helpers and asserts that the
three "野鸡框架" entries occupy [1]-[3], 应用 occupies [4]-[5], and mk <n>
routes to the expected submenu on both Linux and Termux.
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"


def _extract_menu_main() -> str:
    lines = MK.read_text(encoding="utf-8").splitlines()
    start = next(i for i, line in enumerate(lines) if line.startswith("menu_main() {"))
    end = next(i for i in range(start + 1, len(lines)) if lines[i] == "}")
    return "\n".join(lines[start : end + 1])


def _render_menu(termux: bool, direct: str = "") -> str:
    stub = f"""#!/bin/bash
set -uo pipefail
BOLD='' CYAN='' NC='' YELLOW=''
title() {{ echo "TITLE:$*"; }}
show_nav_hint() {{ :; }}
mk_is_termux() {{ return {0 if termux else 1}; }}
mk_platform_label() {{ echo "$({('echo Termux') if termux else ('echo Linux')})"; }}
read_choice() {{ local -n _out_var="$1"; _out_var="0"; }}
info() {{ echo "INFO:$*"; }}
warn() {{ echo "WARN:$*"; }}
error() {{ echo "ERROR:$*"; }}
mk_require_server() {{ return 0; }}
mk_nav_bubble_up() {{ return 1; }}
menu_baota() {{ echo "SUB:baota"; }}
menu_napcat() {{ echo "SUB:napcat"; }}
menu_snowluma() {{ echo "SUB:snowluma"; }}
menu_notrainmeow() {{ echo "SUB:notrainmeow"; }}
menu_kakake() {{ echo "SUB:kakake"; }}
MK_VERSION="TEST"
MK_DIRECT_CHOICE="{direct}"
MK_GO_HOME=0
{_extract_menu_main()}
menu_main
"""
    handle = tempfile.NamedTemporaryFile(
        "w", suffix=".sh", delete=False, encoding="utf-8"
    )
    try:
        handle.write(stub)
        handle.close()
        result = subprocess.run(
            ["bash", handle.name], capture_output=True, text=True, timeout=10
        )
    finally:
        os.unlink(handle.name)
    assert result.returncode == 0, (
        f"menu_main exited {result.returncode}\n"
        f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
    )
    return result.stdout


def _sections(output: str) -> dict[str, list[str]]:
    sections: dict[str, list[str]] = {}
    current: str | None = None
    for line in output.splitlines():
        match = re.search(r"──\s*([^\s─][^─]*?)\s*──", line)
        if match:
            current = match.group(1).strip()
            sections.setdefault(current, [])
            continue
        if current and "[ " in line:
            sections[current].append(line.strip())
    return sections


def _assert_grouping(termux: bool) -> None:
    sections = _sections(_render_menu(termux))
    assert "应用" in sections, f"missing 应用 section: {sections}"
    assert "野鸡框架" in sections, f"missing 野鸡框架 section: {sections}"

    app_lines = sections["应用"]
    wild_lines = sections["野鸡框架"]

    expected_wild = {
        "[ 1]": "NapCat操作",
        "[ 2]": "snowLuma操作",
        "[ 3]": "NotRainMeow操作",
    }
    expected_app = {"[ 4]": "咔咔珂操作", "[ 5]": "宝塔操作"}

    for number, target in expected_wild.items():
        matches = [line for line in wild_lines if number in line and target in line]
        assert len(matches) == 1, (
            f"{number} {target} should appear once under 野鸡框架: {wild_lines}"
        )
    for number, target in expected_app.items():
        matches = [line for line in app_lines if number in line and target in line]
        assert len(matches) == 1, (
            f"{number} {target} should appear once under 应用: {app_lines}"
        )


def _assert_direct_routing(termux: bool) -> None:
    expected = {
        "1": "SUB:napcat",
        "2": "SUB:snowluma",
        "3": "SUB:notrainmeow",
        "4": "SUB:kakake",
        "5": "SUB:baota",
    }
    for choice, route in expected.items():
        output = _render_menu(termux, direct=choice)
        assert route in output, (
            f"mk {choice} should route to {route}; output:\n{output}"
        )


def main() -> None:
    for termux in (False, True):
        label = "Termux" if termux else "Linux"
        try:
            _assert_grouping(termux)
            _assert_direct_routing(termux)
        except AssertionError as exc:
            raise AssertionError(f"[{label}] {exc}") from exc
    print("mk menu grouping + direct routing OK (Linux + Termux)")


if __name__ == "__main__":
    main()
