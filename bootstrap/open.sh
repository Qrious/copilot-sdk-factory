#!/usr/bin/env bash
# Makes the web app reachable at http://localhost:8080, from WSL and (through
# WSL's localhost forwarding) from Windows. It listens on 127.0.0.1 only: the
# app has no login, so it must not be reachable from the network.
set -euo pipefail
echo "Copilot Factory: http://localhost:8080  (Ctrl+C stops the forward, not the factory)"
while true; do
  kubectl -n cf-control port-forward --address 127.0.0.1 svc/cf-api 8080:8080 || true
  echo "Forward dropped; reconnecting in 2 seconds"
  sleep 2
done
