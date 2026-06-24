#!/usr/bin/env bash
# 一键部署 youtube-transcript-fetch-service 到境外 Linux 服务器（阿里云香港）。
# 自动处理：Node + yt-dlp + deno 安装、服务(systemd)、nginx 反代、Let's Encrypt TLS 证书。
# 部署完成后 https://<域名>/ 直接可用。
#
# 凭证来自非 git 的 .secrets/：
#   .secrets/deploy.env   —— DEPLOY_HOST / DEPLOY_USER / DEPLOY_PASSWORD / DEPLOY_DOMAIN / CERTBOT_EMAIL
#   .secrets/service.env  —— 服务运行时配置（AUTH_TOKEN / PROXY_URL / 工具路径 等）
#
# 用法：bash transcript-service/deploy.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SVC_DIR="$REPO_ROOT/transcript-service"
SECRETS="$REPO_ROOT/.secrets"
DEPLOY_ENV="$SECRETS/deploy.env"
SERVICE_ENV="$SECRETS/service.env"

REMOTE_DIR="/opt/youtube-transcript-service"
REMOTE_ENV="/etc/youtube-transcript-service.env"
SERVICE_NAME="youtube-transcript-service"

[[ -f "$DEPLOY_ENV" ]]  || { echo "缺少 $DEPLOY_ENV"; exit 1; }
[[ -f "$SERVICE_ENV" ]] || { echo "缺少 $SERVICE_ENV"; exit 1; }

# shellcheck disable=SC1090
source "$DEPLOY_ENV"
: "${DEPLOY_HOST:?deploy.env 缺少 DEPLOY_HOST}"
: "${DEPLOY_USER:?deploy.env 缺少 DEPLOY_USER}"
: "${DEPLOY_DOMAIN:?deploy.env 缺少 DEPLOY_DOMAIN}"
: "${CERTBOT_EMAIL:?deploy.env 缺少 CERTBOT_EMAIL}"

PORT="$(grep -E '^PORT=' "$SERVICE_ENV" | head -1 | cut -d= -f2 | tr -d '[:space:]')"
PORT="${PORT:-8787}"

SSH_OPTS=(-o StrictHostKeyChecking=no -o ConnectTimeout=20)
if [[ -n "${DEPLOY_PASSWORD:-}" ]]; then
  command -v sshpass >/dev/null || { echo "需要 sshpass（brew install hudochenkov/sshpass/sshpass）"; exit 1; }
  export SSHPASS="$DEPLOY_PASSWORD"
  SSHX=(sshpass -e ssh "${SSH_OPTS[@]}")
  SCPX=(sshpass -e scp "${SSH_OPTS[@]}")
else
  SSHX=(ssh "${SSH_OPTS[@]}")
  SCPX=(scp "${SSH_OPTS[@]}")
fi
TARGET="$DEPLOY_USER@$DEPLOY_HOST"

echo "==> 打包服务代码（零依赖，无需 npm install）"
TGZ="$(mktemp -t transcript-svc.XXXXXX.tgz)"
tar czf "$TGZ" -C "$SVC_DIR" package.json src systemd

echo "==> 上传代码"
"${SCPX[@]}" "$TGZ" "$TARGET:/tmp/transcript-svc.tgz"
rm -f "$TGZ"

echo "==> 上传运行时配置到 $REMOTE_ENV"
"${SSHX[@]}" "$TARGET" "umask 077 && cat > $REMOTE_ENV && chmod 600 $REMOTE_ENV" < "$SERVICE_ENV"

echo "==> 远端安装与配置（Node / yt-dlp / deno / 服务 / nginx / TLS）"
"${SSHX[@]}" "$TARGET" \
  REMOTE_DIR="$REMOTE_DIR" REMOTE_ENV="$REMOTE_ENV" SERVICE_NAME="$SERVICE_NAME" \
  DOMAIN="$DEPLOY_DOMAIN" EMAIL="$CERTBOT_EMAIL" PORT="$PORT" bash -s <<'REMOTE'
set -euo pipefail

echo "  [1/8] 基础软件（node/nginx/unzip/curl）"
command -v node  >/dev/null || dnf install -y nodejs >/dev/null 2>&1 || (curl -fsSL https://rpm.nodesource.com/setup_20.x | bash - && dnf install -y nodejs)
command -v nginx >/dev/null || dnf install -y nginx >/dev/null 2>&1
command -v unzip >/dev/null || dnf install -y unzip >/dev/null 2>&1
command -v curl  >/dev/null || dnf install -y curl  >/dev/null 2>&1
echo "      node $(node -v)"

echo "  [2/8] yt-dlp（standalone，自带 python）"
curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp
chmod +x /usr/local/bin/yt-dlp
echo "      yt-dlp $(/usr/local/bin/yt-dlp --version 2>/dev/null)"

echo "  [3/8] deno（JS 运行时，供 yt-dlp 解 nsig/PO token）"
if [ ! -x /usr/local/bin/deno ]; then
  curl -fsSL https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip -o /tmp/deno.zip
  unzip -o /tmp/deno.zip -d /usr/local/bin >/dev/null && chmod +x /usr/local/bin/deno && rm -f /tmp/deno.zip
fi
echo "      deno $(/usr/local/bin/deno --version 2>/dev/null | head -1)"

echo "  [4/8] 部署服务代码"
mkdir -p "$REMOTE_DIR"
tar xzf /tmp/transcript-svc.tgz -C "$REMOTE_DIR" && rm -f /tmp/transcript-svc.tgz

echo "  [5/8] systemd 服务"
install -m 0644 "$REMOTE_DIR/systemd/youtube-transcript-service.service" "/etc/systemd/system/${SERVICE_NAME}.service"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
systemctl restart "$SERVICE_NAME"

echo "  [6/8] nginx 反代（HTTP，含 ACME 挑战目录）"
mkdir -p /var/www/acme
cat > /etc/nginx/conf.d/yt-caption.conf <<NGINX
server {
    listen 80;
    server_name ${DOMAIN};
    location /.well-known/acme-challenge/ { root /var/www/acme; }
    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_read_timeout 120s;
    }
}
NGINX
# SELinux：允许 nginx 反代到本机端口
if command -v getenforce >/dev/null && [ "$(getenforce)" = "Enforcing" ]; then
  setsebool -P httpd_can_network_connect 1 2>/dev/null || true
fi
systemctl enable nginx >/dev/null 2>&1 || true
nginx -t && systemctl restart nginx

echo "  [7/8] 申请 Let's Encrypt 证书（acme.sh + webroot）"
if [ ! -x /root/.acme.sh/acme.sh ]; then
  curl -fsSL https://get.acme.sh | sh -s email="$EMAIL" >/dev/null 2>&1
fi
ACME=/root/.acme.sh/acme.sh
"$ACME" --set-default-ca --server letsencrypt >/dev/null 2>&1 || true
mkdir -p /etc/nginx/ssl
if "$ACME" --issue -d "$DOMAIN" -w /var/www/acme >/dev/null 2>&1 || "$ACME" --issue -d "$DOMAIN" -w /var/www/acme --force >/dev/null 2>&1; then
  "$ACME" --install-cert -d "$DOMAIN" \
    --fullchain-file /etc/nginx/ssl/"$DOMAIN".cer \
    --key-file       /etc/nginx/ssl/"$DOMAIN".key \
    --reloadcmd      "systemctl reload nginx" >/dev/null 2>&1
  # 切换到 HTTPS（80 跳转 443，ACME 挑战保留）
  cat > /etc/nginx/conf.d/yt-caption.conf <<NGINX
server {
    listen 80;
    server_name ${DOMAIN};
    location /.well-known/acme-challenge/ { root /var/www/acme; }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 443 ssl http2;
    server_name ${DOMAIN};
    ssl_certificate     /etc/nginx/ssl/${DOMAIN}.cer;
    ssl_certificate_key /etc/nginx/ssl/${DOMAIN}.key;
    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_read_timeout 120s;
    }
}
NGINX
  nginx -t && systemctl reload nginx
  TLS_OK=1
else
  echo "      ⚠️ 证书申请失败（多半是 80 端口未在安全组放行，或 DNS 未生效）。HTTP 仍可用。"
  TLS_OK=0
fi

echo "  [8/8] 防火墙放行 80/443"
if systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-service=http  >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-service=https >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null 2>&1 || true
fi

echo "  --- 服务状态 ---"
systemctl --no-pager --lines=4 status "$SERVICE_NAME" | tail -5 || true
echo "  --- 本地健康检查 ---"
curl -s "http://127.0.0.1:${PORT}/healthz" && echo
[ "${TLS_OK:-0}" = "1" ] && { echo "  --- HTTPS 健康检查 ---"; curl -sk "https://${DOMAIN}/healthz" && echo; }
REMOTE

echo
echo "==> 部署完成。"
echo "   外网入口： https://$DEPLOY_DOMAIN/healthz"
echo "   ⚠️ 阿里云【安全组】需放行入方向 TCP 80 和 443。"
echo "   调用示例："
echo "   curl -H 'Authorization: Bearer <AUTH_TOKEN>' \\"
echo "     'https://$DEPLOY_DOMAIN/transcript?v=https://www.youtube.com/watch?v=xRh2sVcNXQ8'"
