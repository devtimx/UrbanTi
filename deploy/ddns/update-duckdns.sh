#!/bin/sh
# UrbanTi by DevTiMx - DuckDNS updater for matriz nodes with a dynamic IP.
# Reads configuration from /etc/urbanti/ddns.env (chmod 600):
#   DUCKDNS_DOMAIN=urbanti-matriz
#   DUCKDNS_TOKEN=replace-with-duckdns-token
#   # Optional override for the public IP source:
#   # IPV4_URL=https://api.ipify.org
# Never prints the token or the full request URL.
set -eu

CONFIG_FILE="${URBANTI_DDNS_ENV:-/etc/urbanti/ddns.env}"
if [ -r "$CONFIG_FILE" ]; then
  # shellcheck disable=SC1090
  . "$CONFIG_FILE"
fi

: "${DUCKDNS_DOMAIN:?DUCKDNS_DOMAIN es obligatorio}"
: "${DUCKDNS_TOKEN:?DUCKDNS_TOKEN es obligatorio}"
IPV4_URL="${IPV4_URL:-https://api.ipify.org}"

PUBLIC_IP="$(curl -fsS --max-time 10 "$IPV4_URL" | tr -d '[:space:]')"
if [ -z "$PUBLIC_IP" ]; then
  echo "No se pudo obtener la IP publica" >&2
  exit 1
fi

RESPONSE="$(curl -fsS --max-time 15 \
  "https://www.duckdns.org/update?domains=${DUCKDNS_DOMAIN}&token=${DUCKDNS_TOKEN}&ip=${PUBLIC_IP}")"
if [ "$RESPONSE" != "OK" ]; then
  echo "DuckDNS rechazo la actualizacion para ${DUCKDNS_DOMAIN}" >&2
  exit 1
fi
echo "DuckDNS actualizado para ${DUCKDNS_DOMAIN} -> ${PUBLIC_IP}"
