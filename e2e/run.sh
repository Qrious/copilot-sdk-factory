#!/usr/bin/env bash
# The end-to-end test: k3s in a Docker container, the factory deployed from
# deploy/ through e2e/overlay, a fake Azure DevOps, and the scripted agent in
# place of Copilot. Needs Docker, kubectl, openssl and Node 24.
#
#   e2e/run.sh              build, deploy, check, then delete the cluster
#   KEEP=1 e2e/run.sh       leave the cluster running (KUBECONFIG is printed)
#   SKIP_BUILD=1 e2e/run.sh use the images already built
#
# What it does not cover: Sysbox (the Docker VM has none, so session pods run
# under the default runtime) and Copilot itself. See e2e/README.md.
set -euo pipefail
cd "$(dirname "$0")/.."

NAME="${E2E_CLUSTER:-cf-e2e}"
K3S_IMAGE="${K3S_IMAGE:-rancher/k3s:v1.36.5-k3s1}"
API_PORT="${E2E_API_PORT:-18080}"
ADO_PORT="${E2E_ADO_PORT:-18443}"
KUBE_PORT="${E2E_KUBE_PORT:-16443}"
WORK="$(mktemp -d)"
export KUBECONFIG="$WORK/kubeconfig"
pids=()

say() { printf '\n== %s\n' "$*"; }
cleanup() {
  for pid in "${pids[@]:-}"; do
    [ -n "$pid" ] || continue
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  if [ "${KEEP:-0}" = "1" ]; then
    echo "Cluster kept. export KUBECONFIG=$KUBECONFIG  (delete with: docker rm -f $NAME)"
  else
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

say "k3s in Docker ($K3S_IMAGE)"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --privileged --tmpfs /run --tmpfs /var/run \
  -p "127.0.0.1:${KUBE_PORT}:6443" "$K3S_IMAGE" \
  server --disable traefik --disable servicelb --disable metrics-server --tls-san 127.0.0.1 >/dev/null
until docker exec "$NAME" test -s /etc/rancher/k3s/k3s.yaml 2>/dev/null; do sleep 1; done
docker exec "$NAME" cat /etc/rancher/k3s/k3s.yaml | sed "s#https://127.0.0.1:6443#https://127.0.0.1:${KUBE_PORT}#" > "$KUBECONFIG"
until [ -n "$(kubectl get nodes -o name 2>/dev/null)" ]; do sleep 1; done
kubectl wait node --all --for=condition=Ready --timeout=120s

# IMAGE_TAG builds under another tag (for a second checkout testing at the
# same time); inside the cluster the images are always :dev, as deploy/ expects.
TAG="${IMAGE_TAG:-dev}"
if [ "${SKIP_BUILD:-0}" != "1" ]; then
  say "Images"
  docker build -q -f Dockerfile.control -t "localhost/copilot-factory/control:$TAG" .
  docker build -q -f Dockerfile.runner -t "localhost/copilot-factory/runner:$TAG" .
fi
# The fake GitHub's SSH server, on the control image (seconds, and from the cache after the first time).
docker build -q -f e2e/fake-ssh/Dockerfile --build-arg "BASE=localhost/copilot-factory/control:$TAG" -t localhost/copilot-factory/e2e-ssh:dev e2e/fake-ssh >/dev/null
# Only when it is not here yet: a pull that cannot reach the registry would hold up a run that does not need it.
docker image inspect postgres:17 >/dev/null 2>&1 || docker pull -q postgres:17 >/dev/null
docker save "localhost/copilot-factory/control:$TAG" "localhost/copilot-factory/runner:$TAG" localhost/copilot-factory/e2e-ssh:dev postgres:17 | docker exec -i "$NAME" ctr -n k8s.io images import - >/dev/null
if [ "$TAG" != "dev" ]; then
  for image in control runner; do
    docker exec "$NAME" ctr -n k8s.io images tag --force "localhost/copilot-factory/$image:$TAG" "localhost/copilot-factory/$image:dev" >/dev/null
  done
fi

say "A certificate authority and certificate for the fake Azure DevOps"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=copilot-factory e2e CA" \
  -keyout "$WORK/ca.key" -out "$WORK/ca.crt" -addext "basicConstraints=critical,CA:TRUE" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=fake-ado" -keyout "$WORK/tls.key" -out "$WORK/tls.csr" 2>/dev/null
printf 'subjectAltName=DNS:fake-ado.cf-fake-ado.svc.cluster.local,DNS:localhost\n' > "$WORK/san.ext"
openssl x509 -req -in "$WORK/tls.csr" -CA "$WORK/ca.crt" -CAkey "$WORK/ca.key" -CAcreateserial -days 2 \
  -extfile "$WORK/san.ext" -out "$WORK/tls.crt" 2>/dev/null

say "Namespaces, secrets and config"
kubectl apply -f deploy/namespaces.yaml >/dev/null
kubectl create namespace cf-fake-ado >/dev/null
random() { head -c 32 /dev/urandom | base64 | tr -d '=+/\n'; }
pat="$(random)"
# GitHub has a token of its own: the fake tells the two apart, and counts the PAT turning up on its GitHub side.
github_token="$(random)"
kubectl -n cf-control create secret generic cf-keys --from-literal=session-signing-key="$(random)" --from-literal=internal-key="$(random)" >/dev/null
kubectl -n cf-control create secret generic cf-postgres --from-literal=password="$(random)" >/dev/null
# The scripted agent never asks for the Copilot token; the broker still needs a value.
kubectl -n cf-control create secret generic cf-credentials --from-literal=ado-pat="$pat" --from-literal=github-token="$github_token" --from-literal=copilot-github-token=unused-in-e2e >/dev/null
# The fake's authority goes in as an extra authority, like a company's TLS-inspecting proxy.
kubectl -n cf-control create configmap cf-extra-ca --from-file=e2e-ca.crt="$WORK/ca.crt" >/dev/null
kubectl -n cf-sessions create configmap cf-extra-ca --from-file=e2e-ca.crt="$WORK/ca.crt" >/dev/null
# An authority for package signatures only, through the script deploy.sh uses.
mkdir "$WORK/signing"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=copilot-factory e2e signing CA" \
  -keyout "$WORK/signing.key" -out "$WORK/signing/signing.pem" -addext "basicConstraints=critical,CA:TRUE" 2>/dev/null
bootstrap/signing-certs.sh "$WORK/signing" "$WORK/signing-ca"
kubectl -n cf-sessions create configmap cf-nuget-signing-ca --from-file="$WORK/signing-ca" >/dev/null
kubectl -n cf-fake-ado create secret generic fake-ado --from-literal=pat="$pat" --from-literal=github-token="$github_token" >/dev/null
# Git with the fake GitHub over SSH: a key for the broker, which the fake's SSH server takes, and that
# server's host key, pinned for the broker. What bootstrap/github-ssh.sh makes in a real setup.
ssh-keygen -q -t ed25519 -N "" -C "copilot-factory e2e" -f "$WORK/ssh-key"
ssh-keygen -q -t ed25519 -N "" -C "fake GitHub" -f "$WORK/ssh-host-key"
echo "fake-ado.cf-fake-ado.svc.cluster.local $(cut -d' ' -f1,2 "$WORK/ssh-host-key.pub")" > "$WORK/known_hosts"
kubectl -n cf-control create secret generic cf-github-ssh --from-file=key="$WORK/ssh-key" --from-file=key.pub="$WORK/ssh-key.pub" --from-file=known_hosts="$WORK/known_hosts" >/dev/null
kubectl -n cf-fake-ado create secret generic fake-ssh --from-file=host_key="$WORK/ssh-host-key" --from-file=authorized_keys="$WORK/ssh-key.pub" >/dev/null
kubectl -n cf-fake-ado create secret tls fake-ado-tls --cert="$WORK/tls.crt" --key="$WORK/tls.key" >/dev/null
kubectl -n cf-fake-ado create configmap fake-ado-server --from-file=server.ts=e2e/fake-ado/server.ts >/dev/null
bootstrap/feed-proxy-cert.sh "$WORK/feed-proxy"
kubectl -n cf-control create secret tls cf-feed-proxy-tls --cert="$WORK/feed-proxy/tls.crt" --key="$WORK/feed-proxy/tls.key" >/dev/null
kubectl -n cf-sessions create configmap cf-session-trust --from-file=ca.crt="$WORK/feed-proxy/ca.crt" >/dev/null
kubectl -n cf-control create configmap factory-instructions --from-file=e2e/instructions/ >/dev/null
# GitHub's git over SSH unless E2E_GITHUB_GIT=https, which is git over https with the token.
GITHUB_GIT="${E2E_GITHUB_GIT:-ssh}"
case "$GITHUB_GIT" in ssh|https) ;; *) echo "E2E_GITHUB_GIT is ssh or https, not $GITHUB_GIT" >&2; exit 2 ;; esac
if [ "$GITHUB_GIT" = ssh ]; then cp e2e/factory.yaml "$WORK/factory.yaml"; else grep -v '# only with E2E_GITHUB_GIT=ssh$' e2e/factory.yaml > "$WORK/factory.yaml"; fi
kubectl -n cf-control create configmap factory-config --from-file=factory.yaml="$WORK/factory.yaml" >/dev/null
kubectl -n cf-egress create configmap egress-allowlist --from-file=allowlist.txt=apps/egress/allowlist.txt >/dev/null

say "A local repository for sessions to clone alongside"
# What local-repos/ is in a real setup: a clone on the cluster's machine, with a
# commit on a branch that exists nowhere else, and a file that is not committed.
git init -q -b main "$WORK/orders-notes"
git -C "$WORK/orders-notes" -c user.name=e2e -c user.email=e2e@copilot-factory.invalid commit -q --allow-empty -m "Start"
git -C "$WORK/orders-notes" checkout -q -b local-only
echo "Only on this machine." > "$WORK/orders-notes/NOTES.md"
git -C "$WORK/orders-notes" add NOTES.md
git -C "$WORK/orders-notes" -c user.name=e2e -c user.email=e2e@copilot-factory.invalid commit -q -m "A local change"
echo "Not committed." > "$WORK/orders-notes/SCRATCH.md"
docker exec "$NAME" mkdir -p /var/lib/copilot-factory/local-repos
docker cp -q "$WORK/orders-notes" "$NAME:/var/lib/copilot-factory/local-repos/orders-notes"

say "The factory"
kubectl apply -k e2e/overlay >/dev/null
kubectl -n cf-fake-ado rollout status deploy/fake-ado --timeout=180s
kubectl -n cf-control rollout status statefulset/cf-postgres --timeout=180s
kubectl -n cf-control rollout status deploy/cf-api deploy/cf-broker --timeout=180s
kubectl -n cf-egress rollout status deploy/cf-egress --timeout=120s
kubectl -n cf-node rollout status daemonset/cf-node-guard --timeout=120s
# The stand-in for a program on the node answers there, so a session's "blocked" is the node guard's doing.
kubectl -n cf-fake-ado rollout status deploy/node-listener --timeout=120s
docker exec "$NAME" busybox wget -q -T 5 -O - http://127.0.0.1:31000/ | grep -q node-listener

kubectl -n cf-control port-forward --address 127.0.0.1 svc/cf-api "${API_PORT}:8080" >/dev/null & pids+=($!)
kubectl -n cf-fake-ado port-forward --address 127.0.0.1 svc/fake-ado "${ADO_PORT}:443" >/dev/null & pids+=($!)
until curl -fsS "http://localhost:${API_PORT}/api/factory" >/dev/null 2>&1; do sleep 1; done

say "Checks"
status=0
E2E_API="http://localhost:${API_PORT}" E2E_ADO="https://localhost:${ADO_PORT}" E2E_GITHUB_GIT="$GITHUB_GIT" NODE_EXTRA_CA_CERTS="$WORK/ca.crt" \
  node e2e/check.ts || status=$?

if [ "$status" != "0" ]; then
  say "Failed. Recent logs:"
  kubectl -n cf-control logs deploy/cf-api --tail=40 || true
  kubectl -n cf-control logs deploy/cf-broker --tail=40 || true
  kubectl -n cf-egress logs deploy/cf-egress --tail=40 || true
  kubectl -n cf-sessions get jobs,pods -o wide || true
  for pod in $(kubectl -n cf-sessions get pods -o name 2>/dev/null); do kubectl -n cf-sessions logs "$pod" --tail=60 || true; done
fi
exit "$status"
