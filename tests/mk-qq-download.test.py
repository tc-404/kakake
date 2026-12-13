"""QQ 文件下载回归：版本清单覆盖范围 + releases API 使用的仓库。

python3 直接运行，不依赖 pytest。用假的 releases JSON 驱动真实函数，
断言的是函数输出与它实际请求的 URL，而不是 grep 脚本文本。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
TEXT = MK.read_text(encoding="utf-8", errors="replace")
LINES = TEXT.splitlines()

TAGS = [
    "3.2.36-55539", "3.2.36-55123", "3.2.35-54395", "3.2.34-53644",
    "3.2.33-52892", "3.2.32-260812", "3.2.32-260730", "3.2.31-260710",
    "3.2.30-50828", "3.2.29-260528", "3.2.28-260429", "3.2.27-260401",
    "3.2.26-260311", "3.2.25-260205", "3.2.23-260108", "3.2.22-251203",
    "3.2.21-251114", "3.2.21-251105", "3.2.20-251023", "3.2.19-250904",
    "3.2.18-250724", "3.2.17-250521", "3.2.16-250401", "3.2.15-250110",
]

MIN_VERSION = re.search(r'^readonly QQ_DL_MIN_VERSION="([^"]+)"', TEXT, re.M).group(1)
REPO = re.search(r'^readonly QQ_DL_REPO="([^"]+)"', TEXT, re.M).group(1)
API_URL = f"https://api.github.com/repos/{REPO}/releases?per_page=100"

HEAD = """
set -uo pipefail
LOG_DIR="$(mktemp -d)"
trap 'rm -rf "$LOG_DIR"' EXIT
QQ_DL_MIN_VERSION="__MIN__"
QQ_DL_API_URL="__API__"
qq_dl_mirror_urls=("")
qq_dl_selected_prefix() { printf ''; }
mk_mirror_join_url() { printf '%s%s' "$1" "$2"; }
qq_dl_pick_asset() { printf '%s\\n' "${1:-}"; }
info()  { :; }
warn()  { :; }
error() { :; }
curl() { printf '%s\\n' "$*" > "$LOG_DIR/url.txt"; cat "$LOG_DIR/releases.json"; }
""".replace("__MIN__", MIN_VERSION).replace("__API__", API_URL)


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


def release_fixture() -> str:
    urls = []
    for tag in TAGS:
        urls.append(
            f"https://github.com/example/QQ-Linux/releases/download/{tag}/QQ-{tag}-amd64.deb"
        )
    body = ",".join('{"browser_download_url":"' + u + '"}' for u in urls)
    return '{"junk":0,"assets":[' + body + "]}"


def functions_src() -> str:
    names = (
        "snowluma_ver_ge",
        "qq_dl_fetch_releases",
        "qq_dl_build_list",
    )
    return "\n".join(extract_function(n) for n in names)


def test_version_list_covers_more_than_three() -> None:
    script = HEAD + "\n" + functions_src() + f"""
cat > "$LOG_DIR/releases.json" <<'JSONEOF'
{release_fixture()}
JSONEOF
qq_dl_build_list
"""
    proc = run_bash(script)
    out = proc.stdout
    assert "3.2.36-55539|" in out, f"缺少最新 3.2.36: {out!r} {proc.stderr!r}"
    assert "3.2.29-260528|" in out, f"缺少 3.2.29: {out!r} {proc.stderr!r}"
    assert "3.2.20-251023|" in out, f"缺少较旧版本 3.2.20（版本下限仍过高）: {out!r} {proc.stderr!r}"
    count = len([x for x in out.splitlines() if x.strip()])
    assert count >= 20, f"版本数只有 {count}，不够多: {out!r}"


def test_release_api_uses_updated_repo() -> None:
    script = HEAD + "\n" + functions_src() + f"""
cat > "$LOG_DIR/releases.json" <<'JSONEOF'
{release_fixture()}
JSONEOF
qq_dl_fetch_releases >/dev/null || true
cat "$LOG_DIR/url.txt"
"""
    proc = run_bash(script)
    assert "repos/soloxiaoye2022/QQ-Linux/releases" in proc.stdout, (
        f"releases API 仍指向旧仓库: {proc.stdout!r} {proc.stderr!r}"
    )


def main() -> None:
    tests = [test_version_list_covers_more_than_three, test_release_api_uses_updated_repo]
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
