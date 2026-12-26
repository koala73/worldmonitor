#!/bin/sh
set -e
export API_UPSTREAM="${API_UPSTREAM:-https://api.worldmonitor.app}"
# nginx refuses to start on an address family the kernel does not offer.
: > /tmp/nginx-listen-ipv6.conf
if [ -e /proc/net/if_inet6 ]; then
  echo 'listen [::]:80;' > /tmp/nginx-listen-ipv6.conf
fi
envsubst '${API_UPSTREAM}' < /etc/nginx/nginx.conf.template > /etc/nginx/nginx.conf
exec nginx -g "daemon off;"
