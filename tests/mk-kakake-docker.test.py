"""咔咔珂 Docker 版回归：识别容器、docker run 参数、日志取初始密钥、形态优先级。"""

from __future__ import annotations

import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
LINES = MK.read_text(encoding="utf-8", errors="replace").splitlines()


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
        return subprocess.run(
            ["bash", path],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=25,
        )
    finally:
        Path(path).unlink(missing_ok=True)


def test_docker_run_container_args() -> None:
    src = extract_function("kakake_docker_run_container")
    proc = run(
        """
set -uo pipefail
LOG="$(mktemp)"; trap 'rm -f "$LOG"' EXIT
docker() { printf '%s\\n' "$@" >> "$LOG"; }
"""
        + "\n"
        + src
        + """
kakake_docker_rootless() { return 1; }
kakake_docker_run_container "/srv/kakake" "ghcr.io/tc-404/kakake:latest" "kakake" 8787
cat "$LOG"
"""
    )
    out = proc.stdout
    assert proc.returncode == 0, proc.stderr
    args = out.splitlines()
    assert args[0] == "run" and "-d" in args
    assert "--init" in args, f"容器应由 --init 做 PID 1: {args}"
    assert "--user" not in args, f"非 rootless 不应覆盖镜像内 node 用户: {args}"
    for token in [
        "--name",
        "kakake",
        "--restart",
        "unless-stopped",
        "mk.kakake=1",
        "mk.kakake.home=/srv/kakake",
        "8787:8787",
        "KAKAKE_DATA_ROOT=/app",
        "KAKAKE_INIT_KEY_FILE=/app/data/.init-key",
        "/srv/kakake/data:/app/data",
        "/srv/kakake/plugins:/app/plugins",
        "/srv/kakake/plugins_two:/app/plugins_two",
        "/srv/kakake/config:/app/config",
        "/srv/kakake/log:/app/log",
        "ghcr.io/tc-404/kakake:latest",
    ]:
        assert token in args, f"缺少参数 {token}: {args}"
    assert args[-1] == "ghcr.io/tc-404/kakake:latest"


def test_detect_container_by_image_or_label() -> None:
    funcs = "\n".join(
        extract_function(n)
        for n in [
            "kakake_docker_engine_installed",
            "kakake_docker_exists",
            "kakake_docker_is_ours",
            "kakake_is_docker",
        ]
    )
    proc = run(
        """
set -uo pipefail
KAKAKE_DOCKER_NAME="kakake-test"
docker() {
  if [[ "$1" == "inspect" && "$2" == "$KAKAKE_DOCKER_NAME" ]]; then return 0; fi
  if [[ "$1" == "inspect" && "$2" == "-f" ]]; then
    case "$3" in
      *Config.Image*) echo "$FAKE_IMG" ;;
      *Labels*) echo "$FAKE_LABEL" ;;
    esac
    return 0
  fi
  return 1
}
"""
        + "\n"
        + funcs
        + """
FAKE_IMG="ghcr.io/tc-404/kakake:latest"; FAKE_LABEL=""
kakake_is_docker && echo BY_IMAGE || echo NOT_IMAGE
FAKE_IMG="redis:7"; FAKE_LABEL=""
kakake_is_docker && echo BY_REDIS || echo NOT_REDIS
FAKE_IMG="redis:7"; FAKE_LABEL="1"
kakake_is_docker && echo BY_LABEL || echo NOT_LABEL
"""
    )
    assert proc.returncode == 0, proc.stderr
    assert "BY_IMAGE" in proc.stdout
    assert "BY_REDIS" not in proc.stdout and "NOT_REDIS" in proc.stdout
    assert "BY_LABEL" in proc.stdout


def test_docker_run_container_passes_initial_password_env() -> None:
    src = extract_function("kakake_docker_run_container")
    proc = run(
        """
set -uo pipefail
LOG="$(mktemp)"; trap 'rm -f "$LOG"' EXIT
docker() { printf '%s\\n' "$@" >> "$LOG"; }
"""
        + "\n"
        + src
        + """
kakake_docker_rootless() { return 1; }
KAKAKE_INITIAL_PASSWORD='InitPass#2026'
KAKAKE_TRUSTED_PROXIES='127.0.0.1,::1'
kakake_docker_run_container "/srv/kakake" "ghcr.io/tc-404/kakake:latest" "kakake" 8787
cat "$LOG"
"""
    )
    assert proc.returncode == 0, proc.stderr
    args = proc.stdout.splitlines()
    assert "KAKAKE_INITIAL_PASSWORD=InitPass#2026" in args, args
    assert "KAKAKE_TRUSTED_PROXIES=127.0.0.1,::1" in args, args
    assert "-e" in args


def test_edition_priority_docker_first() -> None:
    funcs = "\n".join(
        extract_function(n) for n in ["kakake_edition", "kakake_edition_label"]
    )
    proc = run(
        """
set -uo pipefail
"""
        + "\n"
        + funcs
        + """
kakake_is_docker() { return 1; }
kakake_is_portable() { return 1; }
kakake_is_source() { return 1; }
echo "$(kakake_edition):$(kakake_edition_label)"
kakake_is_docker() { return 0; }
echo "$(kakake_edition):$(kakake_edition_label)"
kakake_is_docker() { return 1; }
kakake_is_portable() { return 0; }
echo "$(kakake_edition):$(kakake_edition_label)"
kakake_is_portable() { return 1; }
kakake_is_source() { return 0; }
echo "$(kakake_edition):$(kakake_edition_label)"
kakake_is_docker() { return 0; }
kakake_is_portable() { return 0; }
kakake_is_source() { return 0; }
echo "$(kakake_edition):$(kakake_edition_label)"
"""
    )
    assert proc.returncode == 0, proc.stderr
    lines = proc.stdout.splitlines()
    assert lines == [
        "unknown:未知",
        "docker:Docker 版",
        "portable:便携版",
        "source:源码版",
        "docker:Docker 版",
    ], lines


def test_initial_key_from_docker_logs() -> None:
    funcs = "\n".join(
        extract_function(n)
        for n in ["kakake_initial_key_from_log", "kakake_key_looks_valid"]
    )
    proc = run(
        """
set -uo pipefail
KAKAKE_LOG="/nonexistent-host-log"
KAKAKE_DOCKER_NAME="kakake-test"
kakake_is_docker() { return 0; }
docker() {
  if [[ "$1" == "logs" ]]; then
    printf '\\033[32m登录密钥（初始）           ABCDEFGHIJKLMNOP123\\033[0m\\n'
  fi
}
"""
        + "\n"
        + funcs
        + """
kakake_initial_key_from_log
"""
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "ABCDEFGHIJKLMNOP123", proc.stdout


def test_web_built_true_for_docker() -> None:
    src = extract_function("kakake_web_built")
    proc = run(
        """
set -uo pipefail
KAKAKE_WEB_DIST_INDEX="/nonexistent/index.html"
"""
        + "\n"
        + src
        + """
kakake_is_docker() { return 0; }
kakake_web_built && echo BUILT || echo MISSING
kakake_is_docker() { return 1; }
kakake_web_built && echo BUILT2 || echo MISSING2
"""
    )
    assert proc.returncode == 0, proc.stderr
    assert "BUILT" in proc.stdout and "MISSING2" in proc.stdout


def test_migrate_data_skips_same_bind_and_copies_other_mounts() -> None:
    src = extract_function("kakake_docker_migrate_data_to_host")
    proc = run(
        """
set -uo pipefail
KAKAKE_HOME="$(mktemp -d)"
LOG="$(mktemp)"
trap 'rm -rf "$KAKAKE_HOME" "$LOG"' EXIT
info() { :; }
error() { echo "ERR:$*" >&2; }
docker() {
  if [[ "$1" == "inspect" ]]; then
    printf '/app/data|bind|%s|%s\\n' "" "$KAKAKE_HOME/data"
    printf '/app/plugins|volume|legacy-plugins|/var/lib/docker/volumes/legacy-plugins/_data\\n'
    return 0
  fi
  if [[ "$1" == "cp" ]]; then
    printf '%s\\n' "$2" >> "$LOG"
    return 0
  fi
  return 1
}
"""
        + "\n"
        + src
        + """
kakake_docker_migrate_data_to_host "kakake-legacy"
echo "---"
cat "$LOG"
"""
    )
    assert proc.returncode == 0, proc.stderr
    copied = proc.stdout.split("---", 1)[1].strip().splitlines()
    assert not any(line.startswith("kakake-legacy:/app/data/.") for line in copied), copied
    assert "kakake-legacy:/app/plugins/." in copied, copied
    assert any(line.endswith("/plugins_two/.") for line in copied), copied
    assert any(line.endswith("/config/.") for line in copied), copied
    assert any(line.endswith("/log/.") for line in copied), copied


def test_rootless_docker_detection() -> None:
    src = extract_function("kakake_docker_rootless")
    proc = run(
        """
set -uo pipefail
"""
        + "\n"
        + src
        + """
docker() { [[ "$*" == *SecurityOptions* ]] && printf '%s\\n' "$FAKE_OPTS"; }
FAKE_OPTS='[name=seccomp,profile=builtin name=rootless]'; kakake_docker_rootless && echo R || echo N
FAKE_OPTS='[name=seccomp,profile=builtin]'; kakake_docker_rootless && echo R2 || echo N2
"""
    )
    assert proc.returncode == 0, proc.stderr
    lines = proc.stdout.splitlines()
    assert lines == ["R", "N2"], lines


def test_docker_run_rootless_uses_mapped_root() -> None:
    src = extract_function("kakake_docker_run_container")
    proc = run(
        """
set -uo pipefail
LOG="$(mktemp)"; trap 'rm -f "$LOG"' EXIT
docker() { printf '%s\\n' "$@" >> "$LOG"; }
"""
        + "\n"
        + src
        + """
kakake_docker_rootless() { return 0; }
kakake_docker_run_container "/srv/kakake" "kakake:local" "kakake" 8787
cat "$LOG"
"""
    )
    assert proc.returncode == 0, proc.stderr
    args = proc.stdout.splitlines()
    assert "--user" in args, args
    assert args[args.index("--user") + 1] == "0:0", args
    assert "--init" in args, args
