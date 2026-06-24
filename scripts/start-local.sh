#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Transcript Forge local start"

echo "==> Clearing shell proxy variables for local Wrangler commands"
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

if [ ! -d "node_modules" ]; then
  echo "==> Installing dependencies"
  npm install
else
  echo "==> Dependencies already installed"
fi

if [ ! -f ".dev.vars" ]; then
  echo "==> Warning: .dev.vars not found. Local secrets and ISP proxy config will be unavailable."
fi

echo "==> Applying local D1 migrations"
npx wrangler d1 migrations apply youtube_transcript_article_worker --local

echo "==> Starting local Worker"
echo "==> Open the URL printed by wrangler, usually http://localhost:8787"
npm run dev
