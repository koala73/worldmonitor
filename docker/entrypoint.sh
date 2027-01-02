#!/bin/sh
set -e

# Docker secrets → env var bridge
# Reads /run/secrets/KEYNAME files and exports as env vars.
# Secrets take priority over env vars set via docker-compose environment block.
if [ -d /run/secrets ]; then
  for secret_file in /run/secrets/*; do
    [ -f "$secret_file" ] || continue
    key=$(basename "$secret_file")
    value=$(cat "$secret_file" | tr -d '\n')
    export "$key"="$value"
  done
fi

node /app/validate-session-secret.mjs

# This image is always the public Docker ingress, with or without Compose.
# The sidecar's default (desktop) mode serves /api/local-* management to any
# caller nginx forwards with the internal token, so the mode is not optional.
export LOCAL_API_MODE=docker
export LOCAL_API_PORT="${LOCAL_API_PORT:-46123}"
if [ -z "${LOCAL_API_TOKEN:-}" ]; then
  LOCAL_API_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")"
  export LOCAL_API_TOKEN
fi

node /app/render-nginx-realip.mjs

# nginx refuses to start on an IPv6 listener when the kernel has IPv6 turned off,
# so add it only where the kernel offers IPv6.
NGINX_IPV6_LISTEN=""
if [ -f /proc/net/if_inet6 ]; then
  NGINX_IPV6_LISTEN="listen [::]:8080;"
fi
export NGINX_IPV6_LISTEN

envsubst '$LOCAL_API_PORT $LOCAL_API_TOKEN $NGINX_IPV6_LISTEN' < /etc/nginx/nginx.conf.template > /tmp/nginx.conf
exec /usr/bin/supervisord -c /etc/supervisor/conf.d/worldmonitor.conf
