#!/usr/bin/env python3
"""NeoTab 统一打包脚本（标准库实现；仅 crx 需要本机 openssl）。

    python3 build.py            # 默认只出 Firefox XPI：dist/neotab-<ver>-firefox.xpi
    python3 build.py crx        # 再加出 Chrome CRX：dist/neotab-<ver>.crx
    python3 build.py zip        # 再加出 Chrome Web Store 用 ZIP：dist/neotab-<ver>.zip
    python3 build.py crx zip    # 三个全出

仓库根目录的 manifest.json 是 Chrome / Firefox 共用唯一真源，产物只做最小变换：
  - xpi：原样保留 browser_specific_settings.gecko（Firefox 必需），不动的字节直接入包；
  - crx / zip：去掉 browser_specific_settings（Chrome 不认识的键，避免加载告警），
    其余字段与权限保持一致。
两套产物都用同一份运行时白名单收文件：manifest.json / newtab.html 以及
_locales/ assets/ builtin/ css/ icons/ js/，固定时间戳排序，同内容字节可复现。

CRX3 说明：首次 `build.py crx` 会在项目根生成签名密钥 .crx-key.pem（已 gitignore），
扩展 ID 由该公钥派生并保持不变；密钥只存本地，务必自行备份，丢了扩展 ID 就会变。
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent

# 运行时白名单：目录会递归收录，文件按原名收录
INCLUDE_DIRS = ("_locales", "assets", "builtin", "css", "icons", "js")
INCLUDE_FILES = ("manifest.json", "newtab.html")

# 即使位于白名单目录内也跳过
SKIP_NAMES = {".DS_Store", "Thumbs.db", "__pycache__"}
SKIP_SUFFIXES = (".pyc", ".pyo", ".log", ".tmp", ".bak")

# 固定时间戳，保证相同内容产出字节一致的压缩包
FIXED_DATE_TIME = (1980, 1, 1, 0, 0, 0)

KEY_FILE = ROOT / ".crx-key.pem"
CRX3_MAGIC = b"Cr24"
CRX3_SIGN_PREFIX = b"CRX3 SignedData\x00"


# ---------------------------------------------------------------- 采集与校验

def load_manifest() -> dict:
    return json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))


def collect() -> list[str]:
    """按白名单收集运行时文件，返回相对 ROOT 的 posix 路径。"""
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

    rels = [p.relative_to(ROOT).as_posix() for p in files]
    if len(rels) != len(set(rels)):
        raise SystemExit("发现重复条目，已中止")
    return sorted(rels, key=lambda s: (s != "manifest.json", s))


def manifest_bytes_for(target: str) -> tuple[bytes, dict]:
    """按目标产物生成 manifest.json 字节；xpi 原样使用仓库文件。"""
    raw = (ROOT / "manifest.json").read_bytes()
    manifest = json.loads(raw)
    if target == "xpi":
        return raw, manifest
    if "browser_specific_settings" in manifest:
        manifest = dict(manifest)
        manifest.pop("browser_specific_settings")
        raw = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    return raw, manifest


def verify_manifest(manifest: dict, names: set[str], target: str) -> None:
    """校验 manifest 引用的静态资源齐全，且满足目标平台要求。"""
    refs: list[str] = []
    refs.extend(manifest.get("icons", {}).values())
    refs.extend(manifest.get("chrome_url_overrides", {}).values())
    for ref in refs:
        if ref.lstrip("/") not in names:
            raise SystemExit(f"manifest 引用的资源未打包: {ref}")

    default_locale = manifest.get("default_locale")
    if default_locale:
        locale_file = f"_locales/{default_locale}/messages.json"
        if locale_file not in names:
            raise SystemExit(f"默认语言词典未打包: {locale_file}")

    gecko = manifest.get("browser_specific_settings", {}).get("gecko", {})
    if target == "xpi":
        if not gecko.get("id"):
            raise SystemExit("manifest 缺少 browser_specific_settings.gecko.id")
        dcp = gecko.get("data_collection_permissions", {})
        if not isinstance(dcp.get("required"), list) or not dcp["required"]:
            raise SystemExit("manifest 缺少 gecko.data_collection_permissions.required")
    elif "browser_specific_settings" in manifest:
        raise SystemExit("Chrome 产物仍含 browser_specific_settings")

    if "favicon" in manifest.get("permissions", []):
        raise SystemExit("manifest 不应包含 Chromium 专有的 favicon 权限")


# ---------------------------------------------------------------- ZIP / XPI

def build_zip(rels: list[str], manifest_bytes: bytes) -> bytes:
    """按固定顺序/时间戳生成确定性 ZIP 字节流，manifest.json 置顶。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in rels:
            info = zipfile.ZipInfo(rel, date_time=FIXED_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o644 << 16
            data = manifest_bytes if rel == "manifest.json" else (ROOT / rel).read_bytes()
            zf.writestr(info, data)
    return buf.getvalue()


def verify_zip(payload: bytes, target: str) -> None:
    with zipfile.ZipFile(io.BytesIO(payload)) as zf:
        bad = zf.testzip()
        if bad:
            raise SystemExit(f"压缩包损坏: {bad}")
        names = zf.namelist()
        if "manifest.json" not in names or names[0] != "manifest.json":
            raise SystemExit("manifest.json 未置顶")
        if any(n.startswith("/") or ".." in Path(n).parts for n in names):
            raise SystemExit("压缩包路径不合法")
        verify_manifest(json.loads(zf.read("manifest.json")), set(names), target)


# ---------------------------------------------------------------- CRX3

def run(cmd: list[str], data: bytes | None = None) -> bytes:
    proc = subprocess.run(cmd, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise SystemExit(f"命令失败: {' '.join(cmd)}\n{proc.stderr.decode(errors='replace')}")
    return proc.stdout


def ensure_key() -> None:
    if KEY_FILE.exists():
        return
    KEY_FILE.write_bytes(run(["openssl", "genrsa", "2048"]))
    KEY_FILE.chmod(0o600)
    print(f"已生成新的签名密钥 {KEY_FILE.name}（已 gitignore），请妥善备份；扩展 ID 由它派生")


def public_key_der() -> bytes:
    return run(["openssl", "rsa", "-in", str(KEY_FILE), "-pubout", "-outform", "DER"])


def extension_id(pub_der: bytes) -> str:
    digest = hashlib.sha256(pub_der).digest()[:16]
    return "".join(chr(ord("a") + (b >> 4)) + chr(ord("a") + (b & 0x0F)) for b in digest)


def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _field(number: int, payload: bytes) -> bytes:
    """protobuf 长度定界字段（wire type 2）。"""
    return _varint((number << 3) | 2) + _varint(len(payload)) + payload


def build_crx(payload: bytes) -> tuple[bytes, str]:
    """组装 CRX3：Cr24 + 版本 + header 长度 + CrxFileHeader protobuf + zip。"""
    pub = public_key_der()
    crx_id = hashlib.sha256(pub).digest()[:16]

    # SignedData { bytes crx_id = 1; }；签名覆盖 "CRX3 SignedData\0" + 长度 + SignedData + zip
    signed_header_data = _field(1, crx_id)
    signed = CRX3_SIGN_PREFIX + struct.pack("<I", len(signed_header_data)) + signed_header_data + payload
    if not shutil.which("openssl"):
        raise SystemExit("生成 CRX 需要本机 openssl（XPI / ZIP 不需要）")
    signature = run(["openssl", "dgst", "-sha256", "-sign", str(KEY_FILE)], signed)

    # AsymmetricKeyProof { public_key = 1; signature = 2; }
    proof = _field(1, pub) + _field(2, signature)
    # CrxFileHeader { sha256_with_rsa = 2; signed_header_data = 10000; }
    header = _field(2, proof) + _field(10000, signed_header_data)
    crx = CRX3_MAGIC + struct.pack("<II", 3, len(header)) + header + payload
    return crx, extension_id(pub)


def verify_crx(crx: bytes, payload: bytes) -> None:
    """结构 + 密码学自检：重解 header，用公钥验签。"""
    if crx[:4] != CRX3_MAGIC:
        raise SystemExit("CRX 魔数错误")
    version, header_len = struct.unpack("<II", crx[4:12])
    if version != 3:
        raise SystemExit(f"CRX 版本错误: {version}")
    header = crx[12:12 + header_len]
    if crx[12 + header_len:] != payload:
        raise SystemExit("CRX 负载与 ZIP 不一致")

    # 解析 CrxFileHeader 中的 sha256_with_rsa 与 signed_header_data
    def read_varint(buf: bytes, i: int) -> tuple[int, int]:
        result = shift = 0
        while True:
            byte = buf[i]
            i += 1
            result |= (byte & 0x7F) << shift
            if not byte & 0x80:
                return result, i
            shift += 7

    i, proof, signed_header_data = 0, b"", b""
    while i < len(header):
        key, i = read_varint(header, i)
        length, i = read_varint(header, i)
        value = header[i:i + length]
        i += length
        if key == (2 << 3 | 2):
            proof = value
        elif key == (10000 << 3 | 2):
            signed_header_data = value

    j, pub, signature = 0, b"", b""
    while j < len(proof):
        key, j = read_varint(proof, j)
        length, j = read_varint(proof, j)
        value = proof[j:j + length]
        j += length
        if key == (1 << 3 | 2):
            pub = value
        elif key == (2 << 3 | 2):
            signature = value
    if not pub or not signature or not signed_header_data:
        raise SystemExit("CRX header 缺少公钥/签名/SignedData")

    signed = CRX3_SIGN_PREFIX + struct.pack("<I", len(signed_header_data)) + signed_header_data + payload
    with tempfile.TemporaryDirectory() as tmp:
        pem = Path(tmp) / "pub.pem"
        pem.write_bytes(run(["openssl", "rsa", "-pubin", "-inform", "DER", "-outform", "PEM"],
                            pub))
        sig = Path(tmp) / "sig.bin"
        sig.write_bytes(signature)
        data = Path(tmp) / "signed.bin"
        data.write_bytes(signed)
        proc = subprocess.run(["openssl", "dgst", "-sha256", "-verify", str(pem),
                               "-signature", str(sig), str(data)],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            raise SystemExit(f"CRX 签名验证失败: {proc.stderr.decode(errors='replace')}")


# ---------------------------------------------------------------- 主流程

def main() -> int:
    parser = argparse.ArgumentParser(
        description="NeoTab 打包：默认出 Firefox XPI，加 crx / zip 再出 Chrome 产物")
    parser.add_argument("targets", nargs="*", choices=("crx", "zip"),
                        metavar="{crx,zip}", help="额外产物：crx 或 zip（可同时给）")
    parser.add_argument("--no-lint", action="store_true", help="跳过 AMO addons-linter 校验")
    args = parser.parse_args()

    version = load_manifest().get("version", "0.0.0")
    dist = ROOT / "dist"
    dist.mkdir(exist_ok=True)
    rels = collect()

    # 1) Firefox XPI（默认产物）
    xpi_manifest, xpi_dict = manifest_bytes_for("xpi")
    xpi_payload = build_zip(rels, xpi_manifest)
    verify_zip(xpi_payload, "xpi")
    xpi_path = dist / f"neotab-{version}-firefox.xpi"
    xpi_path.write_bytes(xpi_payload)
    print(f"已生成 {xpi_path}  (Firefox XPI, NeoTab v{version}, {len(rels)} 个文件, "
          f"{len(xpi_payload) / 1024:.1f} KiB)")

    if not args.no_lint and shutil.which("npx"):
        probe = subprocess.run(["npx", "--no-install", "addons-linter", "--version"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if probe.returncode == 0:
            subprocess.run(["npx", "--no-install", "addons-linter", "-o", "text", str(xpi_path)],
                           check=False)
        else:
            print("提示：未检测到本地 addons-linter，已跳过 AMO 校验", file=sys.stderr)

    # 2) CRX / ZIP（Chrome 产物，共用一份去 gecko 字段的 manifest）
    if "crx" in args.targets or "zip" in args.targets:
        chrome_manifest, chrome_dict = manifest_bytes_for("chrome")
        chrome_payload = build_zip(rels, chrome_manifest)
        verify_zip(chrome_payload, "chrome")

        if "zip" in args.targets:
            zip_path = dist / f"neotab-{version}.zip"
            zip_path.write_bytes(chrome_payload)
            print(f"已生成 {zip_path}  (Chrome ZIP, NeoTab v{version}, {len(rels)} 个文件, "
                  f"{len(chrome_payload) / 1024:.1f} KiB)")

        if "crx" in args.targets:
            if not shutil.which("openssl"):
                raise SystemExit("生成 CRX 需要本机 openssl（可改用 build.py zip，或先安装 openssl）")
            ensure_key()
            crx_bytes, ext_id = build_crx(chrome_payload)
            verify_crx(crx_bytes, chrome_payload)
            crx_path = dist / f"neotab-{version}.crx"
            crx_path.write_bytes(crx_bytes)
            print(f"已生成 {crx_path}  (Chrome CRX3, NeoTab v{version}, {len(crx_bytes) / 1024:.1f} KiB, "
                  f"扩展 ID {ext_id})")

    print("校验通过：manifest 置顶、引用资源齐全、目标平台字段合规、压缩包完整")
    return 0


if __name__ == "__main__":
    sys.exit(main())
