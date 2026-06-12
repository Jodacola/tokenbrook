#!/usr/bin/env bash
# install-server.sh — deploy the tokenbrook server on a Linux VPS.
#
# Builds the server, installs it and the web assets under /opt/tokenbrook, creates
# a dedicated service user and data dir, and installs+enables the systemd unit.
# Run as root (or with sudo) on the VPS, from a checkout of this repo.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "error: run as root (sudo)" >&2
  exit 1
fi

REPO="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX=/opt/tokenbrook
DATA=/var/lib/tokenbrook

echo ">> building tokenbrook-server"
( cd "$REPO/server" && go build -o /tmp/tokenbrook-server ./cmd/tokenbrook-server )

echo ">> creating service user + dirs"
id tokenbrook &>/dev/null || useradd --system --home "$PREFIX" --shell /usr/sbin/nologin tokenbrook
mkdir -p "$PREFIX/web" "$DATA"

echo ">> installing binary + web assets"
install -m 0755 /tmp/tokenbrook-server "$PREFIX/tokenbrook-server"
cp -r "$REPO/web/." "$PREFIX/web/"
chown -R tokenbrook:tokenbrook "$PREFIX" "$DATA"

echo ">> installing systemd unit"
install -m 0644 "$REPO/deploy/tokenbrook.service" /etc/systemd/system/tokenbrook.service
systemctl daemon-reload
systemctl enable --now tokenbrook
systemctl --no-pager status tokenbrook | head -n 5

echo
echo "Server running on :8080. Put Caddy (deploy/Caddyfile) in front for HTTPS."
echo "Build the atlas + frontend before deploying: python build.py --atlas (in repo root)."
