"""NotRainMeow 官方域名切换回归测试。

官方仓库 API 已把 html_url / clone_url / ssh_url 全部指向 rainmeow.de；
旧域名 git.snownative.dpdns.org 只剩兼容（registry 直接 301 到新域名）。
mk 必须把新域名作为主地址，旧域名只作为兜底。
"""

from __future__ import annotations

import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MK = ROOT / "mk"
LINES = MK.read_text(encoding="utf-8", errors="replace").splitlines()
TUTORIAL = ROOT / "使用教程" / "MK工具教程.txt"


def const(name: str) -> str:
    pattern = re.compile(r'^readonly\s+' + re.escape(name) + r'="([^"]*)"')
    for line in LINES:
        m = pattern.match(line)
        if m:
            return m.group(1)
    raise AssertionError(f"找不到常量 {name}")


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
            ["bash", path], capture_output=True, text=True, timeout=20
        )
    finally:
        Path(path).unlink(missing_ok=True)


def test_new_domain_is_primary() -> None:
    host = const("NRM_HOST")
    assert host == "rainmeow.de", f"主域名应为 rainmeow.de，实际 {host!r}"
    for name in ("NRM_RELEASE_API", "NRM_RELEASE_BASE"):
        value = const(name).replace("${NRM_HOST}", host)
        assert "rainmeow.de" in value, f"{name} 没用新域名: {value!r}"
    image = const("NRM_DOCKER_IMAGE").replace("${NRM_HOST}", host)
    assert image.startswith("rainmeow.de/"), f"镜像地址没用新域名: {image!r}"


def test_legacy_domain_only_as_fallback() -> None:
    body = "\n".join(LINES)
    # 旧域名只允许出现在兜底常量和 nrm_latest_tag 的兜底分支里
    occurrences = body.count("git.snownative.dpdns.org")
    assert occurrences <= 2, (
        f"旧域名残留太多（{occurrences} 处），只能留兜底: "
        f"{[i + 1 for i, l in enumerate(LINES) if 'git.snownative.dpdns.org' in l]}"
    )
    assert "NRM_HOST_LEGACY" in body, "必须有旧域名兜底常量"


def test_latest_tag_falls_back_to_legacy_api() -> None:
    src = extract_function("nrm_latest_tag")
    probe = r"""
NRM_HOST='rainmeow.de'
NRM_HOST_LEGACY='git.snownative.dpdns.org'
NRM_RELEASE_API="https://${NRM_HOST}/api/v1/repos/slowsnowwww/NotRainMeow/releases/latest"
curl() {
    url="${!#}"
    case "$url" in
        *rainmeow.de*) return 1 ;;
        *git.snownative.dpdns.org*) echo '{"tag_name":"v0.16.0"}'; return 0 ;;
    esac
    return 1
}
nrm_latest_tag || echo FAILED
"""
    proc = run(src + "\n" + probe)
    assert proc.stdout.strip() == "v0.16.0", (
        f"新域名 API 失败时应回退旧域名: {proc.stdout!r} {proc.stderr!r}"
    )


def test_tutorial_uses_new_domain() -> None:
    text = TUTORIAL.read_text(encoding="utf-8", errors="replace")
    assert "docker login rainmeow.de" in text, "教程登录命令没换成新域名"
    lines = [l for l in text.splitlines() if "git.snownative.dpdns.org" in l]
    assert 1 <= len(lines) <= 2 and all(
        ("迁到" in line or "兜底" in line) for line in lines
    ), f"旧域名只应出现在迁移/兜底说明里，实际: {lines!r}"


def main() -> None:
    cases = (
        test_new_domain_is_primary,
        test_legacy_domain_only_as_fallback,
        test_latest_tag_falls_back_to_legacy_api,
        test_tutorial_uses_new_domain,
    )
    for case in cases:
        try:
            case()
        except AssertionError as exc:
            raise AssertionError(f"[{case.__name__}] {exc}") from exc
    print(f"mk NRM domain OK ({len(cases)} cases)")


if __name__ == "__main__":
    main()
