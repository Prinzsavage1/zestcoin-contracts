#!/bin/sh
# Runs the testnet tool inside a throwaway Node container, so nothing extra is installed on the server.
#   ./run.sh wallet | status | deploy | finalize
set -e
cd "$(dirname "$0")"
exec docker run --rm -v "$PWD":/app -w /app -e TONCENTER_TESTNET_API_KEY node:22-slim \
  sh -c 'test -d node_modules || npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1; node zestc.js "$@"' -- "$@"
