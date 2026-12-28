#!/bin/sh
# Run the unit tests against a given DSH install without touching this checkout:
# a temporary copy of the plugin is linked to it.
# Usage: sh scripts/test-on.sh <path-to-dsh-install>
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
copy="$(mktemp -d)"
trap 'rm -rf "$copy"' EXIT
for entry in client index.js typert.host.js package.json src test scripts; do cp -r "$here/$entry" "$copy/"; done
sh "$copy/scripts/link-dsh.sh" "$1"
cd "$copy"
node --test test/*.test.mjs
