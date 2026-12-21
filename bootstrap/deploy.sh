#!/usr/bin/env bash
# Applies the factory to the cluster. Safe to run again: it keeps the keys and
# credentials that exist, unless you pass --credentials to enter new ones.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f factory.yaml ] || { echo "error: no factory.yaml. Copy factory.example.yaml and fill it in." >&2; exit 1; }
new_credentials=false
rotate_feed_cert=false
for arg in "$@"; do
  case "$arg" in
    --credentials) new_credentials=true ;;
    --rotate-feed-cert) rotate_feed_cert=true ;;
    *) echo "usage: $0 [--credentials] [--rotate-feed-cert]" >&2; exit 2 ;;
  esac
done

kubectl apply -f deploy/namespaces.yaml

kubectl -n cf-control create configmap factory-config --from-file=factory.yaml=factory.yaml --dry-run=client -o yaml | kubectl apply -f -
# Private instructions (instructions/*.md, git-ignored; the README and examples are left out).
instruction_args=()
for file in instructions/*.md; do
  [ -f "$file" ] || continue
  case "$file" in instructions/README.md|*.example.md) continue ;; esac
  instruction_args+=("--from-file=$(basename "$file")=$file")
done
kubectl -n cf-control create configmap factory-instructions "${instruction_args[@]}" --dry-run=client -o yaml | kubectl apply -f -
echo "Instructions loaded: ${#instruction_args[@]} file(s)"

# Extra certificate authorities (certificates/*.crt|cer|pem, git-ignored), such
# as a company's TLS-inspecting proxy. PEM or DER; each must be a certificate.
certs_dir="$(mktemp -d)"
cert_count=0
for file in certificates/*.crt certificates/*.cer certificates/*.pem; do
  [ -f "$file" ] || continue
  name="$(basename "${file%.*}").crt"
  if openssl x509 -in "$file" -noout 2>/dev/null; then
    openssl x509 -in "$file" -out "$certs_dir/$name"
  elif openssl x509 -inform der -in "$file" -noout 2>/dev/null; then
    openssl x509 -inform der -in "$file" -out "$certs_dir/$name"
  else
    echo "error: $file is not a certificate (PEM or DER)" >&2
    exit 1
  fi
  echo "Trusting $(openssl x509 -in "$certs_dir/$name" -noout -subject)"
  cert_count=$((cert_count + 1))
done
for ns in cf-control cf-sessions; do
  kubectl -n "$ns" create configmap cf-extra-ca --from-file="$certs_dir" --dry-run=client -o yaml | kubectl apply -f -
done
rm -rf "$certs_dir"
echo "Extra certificate authorities: $cert_count"

kubectl -n cf-egress create configmap egress-allowlist --from-file=allowlist.txt=apps/egress/allowlist.txt --dry-run=client -o yaml | kubectl apply -f -

exists() { kubectl -n cf-control get secret "$1" >/dev/null 2>&1; }
random() { head -c 32 /dev/urandom | base64 | tr -d '=+/\n'; }

exists cf-keys || kubectl -n cf-control create secret generic cf-keys \
  --from-literal=session-signing-key="$(random)" --from-literal=internal-key="$(random)"
exists cf-postgres || kubectl -n cf-control create secret generic cf-postgres --from-literal=password="$(random)"

# The feed proxy's certificate, and the authority session pods trust for it.
if $rotate_feed_cert || ! exists cf-feed-proxy-tls || ! kubectl -n cf-sessions get configmap cf-session-trust >/dev/null 2>&1; then
  certs="$(mktemp -d)"
  bootstrap/feed-proxy-cert.sh "$certs"
  kubectl -n cf-control create secret tls cf-feed-proxy-tls --cert="$certs/tls.crt" --key="$certs/tls.key" --dry-run=client -o yaml | kubectl apply -f -
  kubectl -n cf-sessions create configmap cf-session-trust --from-file=ca.crt="$certs/ca.crt" --dry-run=client -o yaml | kubectl apply -f -
  rm -rf "$certs"
fi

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
