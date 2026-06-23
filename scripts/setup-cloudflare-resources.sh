#!/usr/bin/env bash
set -euo pipefail

APP_NAME="youtube-transcript-article-worker"
D1_NAME="youtube_transcript_article_worker"
KV_NAME="youtube_transcript_article_kv"
QUEUE_NAME="youtube-transcript-article-side-tasks"

echo "Create Cloudflare resources for ${APP_NAME}"
echo

echo "1. Create D1 database:"
echo "wrangler d1 create ${D1_NAME}"
echo

echo "2. Create KV namespace:"
echo "wrangler kv namespace create ${KV_NAME}"
echo

echo "3. Create optional queue for side tasks:"
echo "wrangler queues create ${QUEUE_NAME}"
echo

echo "4. Copy the returned D1 database_id and KV id into wrangler.toml."
echo

echo "5. Apply migrations:"
echo "wrangler d1 migrations apply ${D1_NAME} --remote"
echo

echo "6. Configure secrets:"
echo "wrangler secret put GEMINI_API_KEY"
echo "wrangler secret put ADMIN_TOKEN"
echo "# Optional Webshare proxy secrets:"
echo "wrangler secret put WEBSHARE_PROXY_HOST"
echo "wrangler secret put WEBSHARE_PROXY_PORT"
echo "wrangler secret put WEBSHARE_USERNAME"
echo "wrangler secret put WEBSHARE_PASSWORD"
echo

echo "7. Deploy:"
echo "npm run deploy"
