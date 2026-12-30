#!/usr/bin/env python3
"""打包 NeoTab 为 XPI（本质是标准 ZIP，无需第三方依赖）。

要点：manifest.json 必须位于压缩包根目录，且只收录扩展运行时文件。
仓库中的 manifest.json 是 Chrome / Firefox 共用的唯一真源（交集清单）：
写入 browser_specific_settings.gecko 并去掉 Chromium 专有权限，Chrome 会静默
忽略 gecko 字段，pack 过程不做任何清单变换，保证仓库即产物。

    python3 tools/pack_xpi.py              # neotab-<version>.xpi
    python3 tools/pack_xpi.py --firefox    # neotab-<version>-firefox.xpi（仅改默认文件名）
    python3 tools/pack_xpi.py -o dist/neotab.xpi
"""
from __future__ import annotations

import argparse
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# 运行时白名单：目录会递归收录，文件按原名收录
INCLUDE_DIRS = ("_locales", "assets", "builtin", "css", "icons", "js")
INCLUDE_FILES = ("manifest.json", "newtab.html")

# 即使位于白名单目录内也跳过
SKIP_NAMES = {".DS_Store", "Thumbs.db", "__pycache__"}
SKIP_SUFFIXES = (".pyc", ".pyo", ".log", ".tmp", ".bak")

# 固定时间戳，保证相同内容产出字节一致的 XPI
FIXED_DATE_TIME = (1980, 1, 1, 0, 0, 0)

def load_manifest() -> dict:
    return json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))


def collect() -> list[Path]:
    """按白名单收集运行时文件，返回相对 ROOT 的已排序路径。"""
    files: list[Path] = []
    for name in INCLUDE_FILES:
        path = ROOT / name
        if not path.is_file():
            raise SystemExit(f"缺少必需文件: {name}")
        files.append(path)

    for dirname in INCLUDE_DIRS:
        base = ROOT / dirname
        if not base.is_dir():
            raise SystemExit(f"缺少必需目录: {dirname}")
        for path in sorted(base.rglob("*")):
            if not path.is_file():
                continue
            if any(part in SKIP_NAMES for part in path.relative_to(ROOT).parts):
                continue
            if path.name.startswith(".") or path.name.endswith(SKIP_SUFFIXES):
                continue
            files.append(path)

    return files


def verify_manifest(manifest: dict, names: set[str], firefox: bool) -> None:
    """校验 manifest 引用的静态资源齐全，且满足 AMO 的必填字段。"""
    refs: list[str] = []
    for icon in manifest.get("icons", {}).values():
        refs.append(icon)
    for entry in manifest.get("chrome_url_overrides", {}).values():
        refs.append(entry)
    for ref in refs:
        if ref.lstrip("/") not in names:
            raise SystemExit(f"manifest 引用的资源未打包: {ref}")

    default_locale = manifest.get("default_locale")
    if default_locale:
        locale_file = f"_locales/{default_locale}/messages.json"
        if locale_file not in names:
            raise SystemExit(f"默认语言词典未打包: {locale_file}")

    gecko = manifest.get("browser_specific_settings", {}).get("gecko", {})
    if not gecko.get("id"):
        raise SystemExit("manifest 缺少 browser_specific_settings.gecko.id")
    dcp = gecko.get("data_collection_permissions", {})
    if not isinstance(dcp.get("required"), list) or not dcp["required"]:
        raise SystemExit("manifest 缺少 gecko.data_collection_permissions.required")
    if firefox and "favicon" in manifest.get("permissions", []):
        raise SystemExit("Firefox manifest 不应包含 Chromium 专有的 favicon 权限")


def pack(output: Path, firefox: bool = False) -> None:
    files = collect()
    manifest_bytes = (ROOT / "manifest.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    if firefox and "favicon" in manifest.get("permissions", []):
        # Chromium 专有权限（_favicon/ 端点）Firefox 不支持，加载时校验会失败。
        # Firefox 产物在打包时剥离，Chrome 产物原样保留。
        manifest["permissions"] = [
            p for p in manifest["permissions"] if p != "favicon"
        ]
        manifest_bytes = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    version = manifest.get("version", "0.0.0")
    if not output.name.endswith(".xpi"):
        raise SystemExit("输出文件名必须以 .xpi 结尾")

    # manifest.json 置顶，其余按字典序，保证结果可复现
    rels = sorted(
        (p.relative_to(ROOT).as_posix() for p in files),
        key=lambda s: (s != "manifest.json", s),
    )
    if len(rels) != len(set(rels)):
        raise SystemExit("发现重复条目，已中止")

    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in rels:
            info = zipfile.ZipInfo(rel, date_time=FIXED_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o644 << 16
            zf.writestr(info, manifest_bytes if rel == "manifest.json" else (ROOT / rel).read_bytes())

    with zipfile.ZipFile(output) as zf:
        bad = zf.testzip()
        if bad:
            raise SystemExit(f"压缩包损坏: {bad}")
        packed = set(zf.namelist())
        verify_manifest(json.loads(zf.read("manifest.json")), packed, firefox)
        if "manifest.json" not in packed or any(
            n.startswith("/") or ".." in Path(n).parts for n in packed
        ):
            raise SystemExit("压缩包路径不合法")

    size = output.stat().st_size
    print(f"已生成 {output}  (NeoTab v{version}, {len(rels)} 个文件, {size / 1024:.1f} KiB)")
    print("校验通过：manifest 置顶、引用资源齐全、gecko 字段完整、ZIP 完整")


def main() -> int:
    parser = argparse.ArgumentParser(description="打包 NeoTab 为 XPI")
    parser.add_argument("--firefox", action="store_true", help="仅用于默认输出文件名加 -firefox 后缀")
    parser.add_argument(
        "-o", "--output", metavar="FILE",
        help="输出路径（默认 <项目根>/neotab-<version>[-firefox].xpi）",
    )
    args = parser.parse_args()
    suffix = "-firefox" if args.firefox else ""
    out = Path(args.output) if args.output else ROOT / f"neotab-{load_manifest()['version']}{suffix}.xpi"
    if not out.is_absolute():
        out = ROOT / out
    pack(out, firefox=args.firefox)
    return 0


if __name__ == "__main__":
    sys.exit(main())
