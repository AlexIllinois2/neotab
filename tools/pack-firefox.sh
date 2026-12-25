#!/usr/bin/env bash
# 生成可提交 AMO 的 NeoTab Firefox XPI。
# 仓库中的 manifest.json 是 Chrome / Firefox 共用的唯一真源，打包不做清单变换。
#
#   tools/pack-firefox.sh                 # 输出 dist/neotab-<version>-firefox.xpi
#   tools/pack-firefox.sh /tmp/test.xpi   # 指定输出路径（相对路径相对项目根）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$ROOT/manifest.json")"
OUT="${1:-$ROOT/dist/neotab-$VERSION-firefox.xpi}"
case "$OUT" in
  /*) ;;
  *) OUT="$ROOT/$OUT" ;;
esac

mkdir -p "$(dirname "$OUT")"
python3 "$ROOT/tools/pack_xpi.py" --firefox -o "$OUT"

# 本地装有官方 linter 时顺带做 AMO 校验；缺失仅提示，不阻断出包
if command -v npx >/dev/null 2>&1 && npx --no-install addons-linter --version >/dev/null 2>&1; then
  npx --no-install addons-linter -o text "$OUT"
else
  echo "提示：未检测到本地 addons-linter，已跳过 AMO 校验" >&2
fi
