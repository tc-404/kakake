"""Docker 镜像归档 tar 自动兜底回归。

覆盖：pull 失败后下载 tar → docker load → 从 load 输出抓真实 RepoTag →
docker tag 成脚本期望的目标镜像名；架构选择；下载/load/tag 失败路径。
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
LINES = MK.read_text(encoding="utf-8", errors="replace").splitlines()

HEAD = """
set -uo pipefail
RED='' GREEN='' YELLOW='' CYAN='' NC=''
LOG_DIR="$(mktemp -d)"
MK_TMP="$(mktemp -d)"
trap 'rm -rf "$LOG_DIR" "$MK_TMP"' EXIT
info() { echo "INFO:$*"; }
warn() { echo "WARN:$*"; }
error() { echo "ERROR:$*"; }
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
    return subprocess.run(
        ["bash", "-c", HEAD + script],
        capture_output=True,
        text=True,
        timeout=30,
    )


def test_function_exists() -> None:
    extract_function("docker_tar_fallback")


def stub_block(load_output: str = "Loaded image: mlikiowa/napcat-docker:v4.18.42",
               curl_fail: bool = False, load_fail: bool = False) -> str:
    curl_body = "exit 1" if curl_fail else "printf 'FAKETAR' > \"$out\"; exit 0"
    load_body = "echo 'load failed' >&2; exit 1" if load_fail else "echo '%s'; exit 0" % load_output
    return f"""
BIN="$(mktemp -d)"
cat > "$BIN/curl" <<'STUB'
#!/usr/bin/env bash
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi
done
{curl_body}
STUB
cat > "$BIN/docker" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  load) {load_body} ;;
  tag) echo "TAG|$2|$3"; exit 0 ;;
esac
exit 0
STUB
chmod +x "$BIN/curl" "$BIN/docker"
export PATH="$BIN:$PATH"
"""


def test_happy_path_tags_real_name_to_target() -> None:
    src = extract_function("docker_tar_fallback")
    script = src + stub_block() + """
docker_tar_fallback "mlikiowa/napcat-docker:latest" \\
  "https://example.invalid/napcat-docker-v4.18.42-amd64.tar" "amd64" "$MK_TMP"
echo "RC=$?"
"""
    proc = run(script)
    assert "RC=0" in proc.stdout, f"兜底应成功: {proc.stdout!r} {proc.stderr!r}"
    assert (
        "TAG|mlikiowa/napcat-docker:v4.18.42|mlikiowa/napcat-docker:latest" in proc.stdout
    ), f"应把 load 出的真实镜像名 tag 成目标名: {proc.stdout!r}"


def test_snowluma_tag_from_daocloud_name() -> None:
    src = extract_function("docker_tar_fallback")
    script = src + stub_block(
        load_output="Loaded image: docker.m.daocloud.io/motricseven7/snowluma:v2.4.2"
    ) + """
docker_tar_fallback "motricseven7/snowluma:latest" \\
  "https://example.invalid/SnowLuma-v2.4.2-docker-amd64.tar" "amd64" "$MK_TMP"
echo "RC=$?"
"""
    proc = run(script)
    assert "RC=0" in proc.stdout, f"兜底应成功: {proc.stdout!r}"
    assert (
        "TAG|docker.m.daocloud.io/motricseven7/snowluma:v2.4.2|motricseven7/snowluma:latest"
        in proc.stdout
    ), f"应处理 daocloud 前缀的真实镜像名: {proc.stdout!r}"


def test_download_failure_returns_nonzero() -> None:
    src = extract_function("docker_tar_fallback")
    script = src + stub_block(curl_fail=True) + """
docker_tar_fallback "mlikiowa/napcat-docker:latest" \\
  "https://example.invalid/x.tar" "amd64" "$MK_TMP"
echo "RC=$?"
"""
    proc = run(script)
    assert "RC=0" not in proc.stdout, f"下载失败应非零: {proc.stdout!r}"


def test_load_failure_returns_nonzero() -> None:
    src = extract_function("docker_tar_fallback")
    script = src + stub_block(load_fail=True) + """
docker_tar_fallback "mlikiowa/napcat-docker:latest" \\
  "https://example.invalid/x.tar" "amd64" "$MK_TMP"
echo "RC=$?"
"""
    proc = run(script)
    assert "RC=0" not in proc.stdout, f"load 失败应非零: {proc.stdout!r}"


def test_build_tar_url_selects_arch() -> None:
    src = extract_function("docker_tar_fallback_tar_url") if (
        "docker_tar_fallback_tar_url" in MK.read_text(encoding="utf-8", errors="replace")
    ) else ""
    if src:
        script = src + """
echo "A=$(docker_tar_fallback_tar_url napcat v4.18.42 amd64)"
echo "B=$(docker_tar_fallback_tar_url snowluma v2.4.2 arm64)"
"""
        proc = run(script)
        assert "napcat-docker-v4.18.42-amd64.tar" in proc.stdout, proc.stdout
        assert "SnowLuma-v2.4.2-docker-arm64.tar" in proc.stdout, proc.stdout


def main() -> None:
    cases = (
        test_function_exists,
        test_happy_path_tags_real_name_to_target,
        test_snowluma_tag_from_daocloud_name,
        test_download_failure_returns_nonzero,
        test_load_failure_returns_nonzero,
        test_build_tar_url_selects_arch,
    )
    for case in cases:
        try:
            case()
        except AssertionError as exc:
            raise AssertionError(f"[{case.__name__}] {exc}") from exc
    print(f"mk docker tar fallback OK ({len(cases)} cases)")


if __name__ == "__main__":
    main()
