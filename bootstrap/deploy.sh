#!/usr/bin/env bash
# Applies the factory to the cluster. Safe to run again: it keeps the keys and
# credentials that exist, unless you pass --credentials to enter new ones.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f factory.yaml ] || { echo "error: no factory.yaml. Copy factory.example.yaml and fill it in." >&2; exit 1; }
new_credentials=false
[ "${1:-}" = "--credentials" ] && new_credentials=true

kubectl apply -f deploy/namespaces.yaml

kubectl -n cf-control create configmap factory-config --from-file=factory.yaml=factory.yaml --dry-run=client -o yaml | kubectl apply -f -
kubectl -n cf-egress create configmap egress-allowlist --from-file=allowlist.txt=apps/egress/allowlist.txt --dry-run=client -o yaml | kubectl apply -f -

exists() { kubectl -n cf-control get secret "$1" >/dev/null 2>&1; }
random() { head -c 32 /dev/urandom | base64 | tr -d '=+/\n'; }

exists cf-keys || kubectl -n cf-control create secret generic cf-keys \
  --from-literal=session-signing-key="$(random)" --from-literal=internal-key="$(random)"
exists cf-postgres || kubectl -n cf-control create secret generic cf-postgres --from-literal=password="$(random)"

if $new_credentials || ! exists cf-credentials; then
  echo "The two credentials are typed here and stored only as a Kubernetes Secret in cf-control."
  echo "Azure DevOps PAT (scopes: Work Items read & write, Code read & write, Packaging read):"
  read -rs ado_pat; echo
  echo "GitHub token for Copilot:"
  read -rs copilot_token; echo
  [ -n "$ado_pat" ] && [ -n "$copilot_token" ] || { echo "error: both are needed" >&2; exit 1; }
  kubectl -n cf-control create secret generic cf-credentials \
    --from-literal=ado-pat="$ado_pat" --from-literal=copilot-github-token="$copilot_token" \
    --dry-run=client -o yaml | kubectl apply -f -
  unset ado_pat copilot_token
fi

kubectl apply -k deploy
# Pick up a changed factory.yaml, allowlist or credential.
kubectl -n cf-control rollout restart deploy/cf-api deploy/cf-broker
kubectl -n cf-egress rollout restart deploy/cf-egress
kubectl -n cf-control rollout status deploy/cf-api deploy/cf-broker --timeout=180s
kubectl -n cf-egress rollout status deploy/cf-egress --timeout=120s
echo "Deployed. Run bootstrap/open.sh and open http://localhost:8080 in Windows."
