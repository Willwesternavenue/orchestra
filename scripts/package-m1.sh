#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
NAME=autonomous-development-orchestrator-m1-v0.1.0
rm -f "$NAME.zip" "$NAME.zip.sha256"
zip -r "$NAME.zip" \
  src tests templates schemas examples config scripts docs prompts \
  package.json package-lock.json tsconfig.json README.md \
  -x "*.orchestrator-data*" -x "*node_modules*" -x "*dist*" -x "*.git*"
shasum -a 256 "$NAME.zip" > "$NAME.zip.sha256"
cat "$NAME.zip.sha256"
