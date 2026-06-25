#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# 部署脚本：构建 → 把 ADMIN_TOKEN 写入 Cloudflare secret → wrangler deploy。
#
# ADMIN_TOKEN 守 /api/admin/* 控制台，并作为 X-Eval-Token 让评测台免 Turnstile。
# 它是「秘密」：只作为参数注入 Cloudflare secret（前端永不可见），绝不硬编码进版本库。
# 解析优先级：命令行参数 > 环境变量 ADMIN_TOKEN > .dev.vars 里的 ADMIN_TOKEN。
#
# 用法：
#   ./scripts/deploy.sh <admin-token>          # 显式传口令
#   ADMIN_TOKEN=xxx ./scripts/deploy.sh        # 走环境变量
#   ./scripts/deploy.sh                         # 回退读 .dev.vars
#   ./scripts/deploy.sh <admin-token> --real   # 附带 --keep-vars --var GEMINI_MODE:real

DEPLOY_EXTRA=""
ADMIN_TOKEN_ARG=""
for a in "$@"; do
  case "$a" in
    --real) DEPLOY_EXTRA="$DEPLOY_EXTRA --keep-vars --var GEMINI_MODE:real" ;;
    --*)    DEPLOY_EXTRA="$DEPLOY_EXTRA $a" ;;   # 透传其它 wrangler flag
    *)      ADMIN_TOKEN_ARG="$a" ;;              # 第一个非 flag 视为 admin token
  esac
done

ADMIN_TOKEN="${ADMIN_TOKEN_ARG:-${ADMIN_TOKEN:-}}"
if [ -z "${ADMIN_TOKEN}" ] && [ -f .dev.vars ]; then
  ADMIN_TOKEN="$(sed -n 's/^ADMIN_TOKEN=//p' .dev.vars | head -n1)"
fi

echo "==> 构建"
npm run build

if [ -n "${ADMIN_TOKEN}" ]; then
  echo "==> 写入 ADMIN_TOKEN 到 Cloudflare secret（明文不回显）"
  printf '%s' "${ADMIN_TOKEN}" | npx wrangler secret put ADMIN_TOKEN
else
  echo "!! 未提供 ADMIN_TOKEN（参数 / 环境变量 / .dev.vars 均无），跳过 secret 写入。" >&2
  echo "   控制台与评测台免验证将不可用。用法：./scripts/deploy.sh <admin-token> [--real]" >&2
fi

echo "==> 部署"
# shellcheck disable=SC2086  # DEPLOY_EXTRA 需按空白拆成多个 flag
npx wrangler deploy $DEPLOY_EXTRA
