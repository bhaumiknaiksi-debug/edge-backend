#!/usr/bin/env bash
# Zero-cost Oracle Cloud Always Free (Mumbai ap-mumbai-1 / Hyderabad ap-hyderabad-1) setup helper.
# Tested for Ubuntu 24.04 on VM.Standard.E2.1.Micro (1 GB RAM, 0 USD) or Ampere A1 Always Free.
set -euo pipefail

if [ "${EUID}" -ne 0 ]; then
  echo "Run with sudo: sudo bash deploy/oci-always-free-setup.sh"
  exit 1
fi

# 1. Add 1 GB swapfile safely so E2.1.Micro (1 GB RAM) never OOMs during npm install / GC spikes
if ! swapon --show | grep -q '/swapfile'; then
  fallocate -l 1G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 2. Install Node.js 22 LTS + git + ufw if not installed
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d 'v')" -lt 22 ]; then
  apt-get update
  apt-get install -y curl ca-certificates git
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# 3. Create unprivileged service user and install app directory
id -u edge >/dev/null 2>&1 || useradd --system --home /opt/edge-backend --shell /usr/sbin/nologin edge
mkdir -p /opt/edge-backend
chown -R edge:edge /opt/edge-backend

echo "Base system ready."
echo "Next steps:"
echo "  1) Clone or sync edge-backend into /opt/edge-backend (chown -R edge:edge /opt/edge-backend)"
echo "  2) Run 'cd /opt/edge-backend && npm ci --omit=dev' as edge"
echo "  3) Create /opt/edge-backend/.env (chmod 600, owned by edge:edge) with EDGE_* & UPSTOX_* env vars"
echo "  4) Install systemd service: cp deploy/edge-backend.service /etc/systemd/system/ && systemctl enable --now edge-backend"
echo "  5) Put Cloudflare Tunnel or Caddy (free HTTPS reverse proxy) in front of 127.0.0.1:10000."
