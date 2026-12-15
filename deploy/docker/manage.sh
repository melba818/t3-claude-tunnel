#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
DATA="$DIR/data"
ENV_FILE="$DIR/.env"

case "${1:-help}" in
  init)
    mkdir -p "$DATA/home" "$DATA/state" "$DATA/tls"
    chown -R 1000:1000 "$DATA" 2>/dev/null || true
    if [ ! -f "$DATA/tls/cert.pem" ]; then
      HOST_IP="${2:-127.0.0.1}"
      openssl req -x509 -newkey ed25519 -nodes \
        -keyout "$DATA/tls/key.pem" \
        -out "$DATA/tls/cert.pem" \
        -days 3650 \
        -subj "/CN=t3-claude-tunnel" \
        -addext "subjectAltName=IP:${HOST_IP},DNS:localhost"
      chmod 600 "$DATA/tls/key.pem"
    fi
    if [ ! -f "$ENV_FILE" ]; then
      TOKEN="$(openssl rand -hex 32)"
      cat > "$ENV_FILE" <<EOF
T3CT_PORT=8787
T3CT_AUTH_TOKEN=${TOKEN}
T3CT_TLS_CERT=/data/tls/cert.pem
T3CT_TLS_KEY=/data/tls/key.pem
EOF
      chmod 600 "$ENV_FILE"
    fi
    FP="$(openssl x509 -in "$DATA/tls/cert.pem" -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':' | tr '[:upper:]' '[:lower:]')"
    echo "Initialized!"
    echo "TLS SHA-256 fingerprint: $FP"
    echo "Auth token stored in:    $ENV_FILE"
    ;;
  up)
    docker compose -f "$DIR/compose.yaml" --env-file "$ENV_FILE" up -d --build
    ;;
  down)
    docker compose -f "$DIR/compose.yaml" down
    ;;
  logs)
    docker compose -f "$DIR/compose.yaml" logs -f --tail=100
    ;;
  claude-login)
    docker exec -it t3-claude-tunnel claude auth login
    ;;
  *)
    echo "Usage: $0 {init [server-ip]|up|down|logs|claude-login}"
    ;;
esac
