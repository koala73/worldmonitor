#!/bin/sh
set -e
export API_UPSTREAM="${API_UPSTREAM:-https://api.worldmonitor.app}"

# nginx refuses to start on an IPv6 listener when the kernel has IPv6 turned off,
# so add it only where the kernel offers IPv6.
NGINX_IPV6_LISTEN=""
if [ -f /proc/net/if_inet6 ]; then
  NGINX_IPV6_LISTEN="listen [::]:80;"
fi
export NGINX_IPV6_LISTEN

envsubst '${API_UPSTREAM} ${NGINX_IPV6_LISTEN}' < /etc/nginx/nginx.conf.template > /etc/nginx/nginx.conf
exec nginx -g "daemon off;"
