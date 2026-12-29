#!/usr/bin/env bash
# Builds the two images and loads them into k3s's containerd. Needs Docker
# (Docker Desktop's WSL integration, or docker.io inside WSL).
set -euo pipefail
cd "$(dirname "$0")/.."

# The images are named localhost/copilot-factory/..., so the cluster never
# looks for them on a public registry. IMAGE_REGISTRY names another one; give
# bootstrap/deploy.sh the same value.
registry="${IMAGE_REGISTRY:-localhost}"
# DOTNET_CHANNELS names the .NET SDKs of the session image, in place of the ones Dockerfile.runner
# installs by itself (10.0 and 10.0.1xx). A repository whose global.json asks for another release or
# feature band needs it in the image: DOTNET_CHANNELS="9.0.3xx 10.0 10.0.1xx" bootstrap/build-images.sh
runner_args=()
if [ -n "${DOTNET_CHANNELS+set}" ]; then
  case "$DOTNET_CHANNELS" in *[!0-9x.\ ]*) echo "error: DOTNET_CHANNELS is a list of SDK channels with spaces between them, such as \"9.0.3xx 10.0 10.0.1xx\", not \"$DOTNET_CHANNELS\"" >&2; exit 1 ;; esac
  runner_args+=(--build-arg "DOTNET_CHANNELS=$DOTNET_CHANNELS")
  echo "The session image gets the .NET SDKs: ${DOTNET_CHANNELS:-none}"
fi
docker build -f Dockerfile.control -t "$registry/copilot-factory/control:dev" .
docker build -f Dockerfile.runner ${runner_args[@]+"${runner_args[@]}"} -t "$registry/copilot-factory/runner:dev" .
# One image at a time. Both in one archive has been seen to leave the runner's
# name on the control image after the import, and a session then starts the wrong program.
for image in control runner; do
  docker save "$registry/copilot-factory/$image:dev" | sudo k3s ctr images import -
done
# Said here, not found out from a session that will not start.
digest() { sudo k3s ctr images ls "name==$registry/copilot-factory/$1:dev" | awk 'NR==2 { print $3 }'; }
control="$(digest control)"; runner="$(digest runner)"
[ -n "$control" ] && [ -n "$runner" ] || { echo "error: k3s does not list both images after the import. See: sudo k3s ctr images ls | grep copilot-factory" >&2; exit 1; }
[ "$control" != "$runner" ] || { echo "error: in k3s the control and the runner name point at the same image ($control). Remove both (sudo k3s ctr images rm ...) and run this again." >&2; exit 1; }
echo "Images loaded. If the factory is already deployed, restart it:"
echo "  kubectl -n cf-control rollout restart deploy/cf-api deploy/cf-broker && kubectl -n cf-egress rollout restart deploy/cf-egress"
