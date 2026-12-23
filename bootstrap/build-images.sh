#!/usr/bin/env bash
# Builds the two images and loads them into k3s's containerd. Needs Docker
# (Docker Desktop's WSL integration, or docker.io inside WSL).
set -euo pipefail
cd "$(dirname "$0")/.."

# The images are named localhost/copilot-factory/..., so the cluster never
# looks for them on a public registry. IMAGE_REGISTRY names another one; give
# bootstrap/deploy.sh the same value.
registry="${IMAGE_REGISTRY:-localhost}"
docker build -f Dockerfile.control -t "$registry/copilot-factory/control:dev" .
docker build -f Dockerfile.runner -t "$registry/copilot-factory/runner:dev" .
docker save "$registry/copilot-factory/control:dev" "$registry/copilot-factory/runner:dev" | sudo k3s ctr images import -
echo "Images loaded. If the factory is already deployed, restart it:"
echo "  kubectl -n cf-control rollout restart deploy/cf-api deploy/cf-broker && kubectl -n cf-egress rollout restart deploy/cf-egress"
