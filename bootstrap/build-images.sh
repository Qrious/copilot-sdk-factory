#!/usr/bin/env bash
# Builds the two images and loads them into k3s's containerd. Needs Docker
# (Docker Desktop's WSL integration, or docker.io inside WSL).
set -euo pipefail
cd "$(dirname "$0")/.."

docker build -f Dockerfile.control -t copilot-factory/control:dev .
docker build -f Dockerfile.runner -t copilot-factory/runner:dev .
docker save copilot-factory/control:dev copilot-factory/runner:dev | sudo k3s ctr images import -
echo "Images loaded. If the factory is already deployed, restart it:"
echo "  kubectl -n cf-control rollout restart deploy/cf-api deploy/cf-broker && kubectl -n cf-egress rollout restart deploy/cf-egress"
