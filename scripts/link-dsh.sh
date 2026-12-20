#!/bin/sh
# Link the installed DeepSeek Harness packages into node_modules so the unit
# tests and a local checkout resolve the same copies the running dsh uses.
# Usage: sh scripts/link-dsh.sh [path-to-dsh-install]
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
dsh_dir="${1:-${DSH_INSTALL_DIR:-}}"
if [ -z "$dsh_dir" ]; then
  bin="$(command -v dsh)"
  dsh_dir="$(cd "$(dirname "$(readlink -f "$bin")")/.." && pwd)"
fi
[ -d "$dsh_dir/node_modules/@deepseek-ai" ] || { echo "not a dsh install: $dsh_dir" >&2; exit 1; }
mkdir -p "$here/node_modules"
ln -sfn "$dsh_dir/node_modules/@deepseek-ai" "$here/node_modules/@deepseek-ai"
ln -sfn "$dsh_dir/node_modules/zod" "$here/node_modules/zod"
echo "linked $dsh_dir/node_modules/{@deepseek-ai,zod}"
