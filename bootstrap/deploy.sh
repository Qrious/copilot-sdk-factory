#!/usr/bin/env bash
# Applies the factory to the cluster. Safe to run again: it keeps the keys and
# credentials that exist, unless you pass --credentials to enter all of them
# again, or --credential <name> to replace one and keep the others
# (github, copilot, azure-devops or sonarqube; it can be given more than once).
set -euo pipefail
cd "$(dirname "$0")/.."

usage() { echo "usage: $0 [--credentials] [--credential github|copilot|azure-devops|sonarqube]... [--rotate-feed-cert]" >&2; exit 2; }
new_credentials=false
rotate_feed_cert=false
replace=()
while [ $# -gt 0 ]; do
  case "$1" in
    --credentials) new_credentials=true ;;
    --credential) [ $# -ge 2 ] || usage; replace+=("$2"); shift ;;
    --credential=*) replace+=("${1#--credential=}") ;;
    --rotate-feed-cert) rotate_feed_cert=true ;;
    *) usage ;;
  esac
  shift
done
# A name that is not one of the credentials is told now, before anything is applied.
for name in ${replace[@]+"${replace[@]}"}; do
  case "$name" in github|copilot|azure-devops|sonarqube) ;; *) echo "error: --credential $name: there is no credential by that name" >&2; usage ;; esac
done
[ -f factory.yaml ] || { echo "error: no factory.yaml. Copy factory.example.yaml and fill it in." >&2; exit 1; }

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

# Authorities trusted for NuGet package signatures (certificates/nuget-signing/,
# git-ignored). A separate opt-in: the ones above are for TLS and never count
# here, and these are not trusted for TLS. Only session pods get them.
signing_dir="$(mktemp -d)"
bootstrap/signing-certs.sh certificates/nuget-signing "$signing_dir"
kubectl -n cf-sessions create configmap cf-nuget-signing-ca --from-file="$signing_dir" --dry-run=client -o yaml | kubectl apply -f -
rm -rf "$signing_dir"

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

# With azureDevOps.auth: entra the broker uses a token from your az sign-in, kept fresh by bootstrap/ado-token.sh.
entra=false
grep -Eq '^[[:space:]]+auth:[[:space:]]*"?entra"?[[:space:]]*(#.*)?$' factory.yaml && entra=true

# Which hosts factory.yaml names: each has its own credential, and one that is not named is not asked for.
ado=false
grep -Eq '^azureDevOps:' factory.yaml && ado=true
github=false
grep -Eq '^github:' factory.yaml && github=true
# With github.git: ssh the broker reaches GitHub for git with an SSH key of its own (bootstrap/github-ssh.sh).
github_ssh=false
$github && grep -Eq '^[[:space:]]+git:[[:space:]]*"?ssh"?[[:space:]]*(#.*)?$' factory.yaml && github_ssh=true

if $new_credentials || ! exists cf-credentials; then
  echo "The credentials are typed here and stored only as a Kubernetes Secret in cf-control."
  if ! $ado; then
    echo "Azure DevOps: factory.yaml has no azureDevOps section, so no PAT is asked for."
    ado_pat=""
  elif $entra; then
    echo "Azure DevOps: azureDevOps.auth is entra, so no PAT is asked for. Run bootstrap/ado-token.sh after this."
    ado_pat=""
  else
    echo "Azure DevOps PAT (scopes: Work Items read & write, Code read & write, Packaging read; Build read for feedback.builds):"
    read -rs ado_pat; echo
  fi
  github_token=""
  if $github; then
    echo "GitHub token for the repositories under github in factory.yaml (a fine-grained token for those repositories:"
    if $github_ssh; then
      echo "Pull requests read & write, Actions read. Git itself goes over SSH, with a key that is set up next; not the Copilot token below):"
    else
      echo "Contents read & write, Pull requests read & write, Actions read; not the Copilot token below):"
    fi
    read -rs github_token; echo
    [ -n "$github_token" ] || { echo "error: factory.yaml lists repositories on GitHub, so a token for them is needed" >&2; exit 1; }
  fi
  echo "GitHub token for Copilot:"
  read -rs copilot_token; echo
  { ! $ado || $entra || [ -n "$ado_pat" ]; } && [ -n "$copilot_token" ] || { echo "error: both are needed" >&2; exit 1; }
  pat=()
  [ -n "$ado_pat" ] && pat=(--from-literal=ado-pat="$ado_pat")
  [ -n "$github_token" ] && pat+=(--from-literal=github-token="$github_token")
  echo "SonarQube user token, with Browse permission on the projects (only with sonarqube.url in factory.yaml; Enter to skip):"
  read -rs sonar_token; echo
  sonar=()
  [ -n "$sonar_token" ] && sonar=(--from-literal=sonarqube-token="$sonar_token")
  kubectl -n cf-control create secret generic cf-credentials \
    ${pat[@]+"${pat[@]}"} --from-literal=copilot-github-token="$copilot_token" ${sonar[@]+"${sonar[@]}"} \
    --dry-run=client -o yaml | kubectl apply -f -
  unset ado_pat github_token copilot_token sonar_token sonar pat
else
  # One credential replaced, the others kept (bootstrap/credential.sh). Without the Secret, or with
  # --credentials, all of them were asked for above, this one among them.
  for name in ${replace[@]+"${replace[@]}"}; do
    bootstrap/credential.sh "$name"
  done
  if $github && [ -z "$(kubectl -n cf-control get secret cf-credentials -o jsonpath='{.data.github-token}' 2>/dev/null)" ]; then
    # The credentials are from before factory.yaml named GitHub: the broker would not start without this one.
    echo "error: factory.yaml lists repositories on GitHub, and the factory has no token for them yet. Run: bootstrap/deploy.sh --credential github" >&2
    exit 1
  fi
fi

# The SSH key and the pinned host keys for git with GitHub. The key there is stays, also with --credentials
# (that reads the host keys again); bootstrap/github-ssh.sh --new-key makes another.
if $github_ssh && { $new_credentials || ! exists cf-github-ssh; }; then
  bootstrap/github-ssh.sh
fi

# Clones on this machine that sessions get alongside their repository
# (local-repos/, git-ignored; LOCAL_REPOS names another folder). The broker
# mounts the folder read only. A volume's folder cannot be changed in place,
# so when it moved the volume is made again; the folder itself is never touched.
local_repos="$(cd "${LOCAL_REPOS:-local-repos}" 2>/dev/null && pwd -P)" || { echo "error: LOCAL_REPOS=${LOCAL_REPOS:-local-repos} is not a folder" >&2; exit 1; }
case "$local_repos" in *[!A-Za-z0-9/._-]*) echo "error: the local-repos folder's path ($local_repos) may only have letters, digits, / . _ and -" >&2; exit 1 ;; esac
mounted="$(kubectl get pv cf-local-repos -o jsonpath='{.spec.hostPath.path}' 2>/dev/null || true)"
if [ -n "$mounted" ] && [ "$mounted" != "$local_repos" ]; then
  kubectl -n cf-control scale deploy/cf-broker --replicas=0 >/dev/null
  kubectl -n cf-control delete pvc cf-local-repos --ignore-not-found --timeout=120s
  kubectl delete pv cf-local-repos --ignore-not-found --timeout=120s
fi
local_count=0
for repo in "$local_repos"/*/; do
  [ -e "${repo}.git" ] || [ -f "${repo}HEAD" ] || continue
  local_count=$((local_count + 1))
done
echo "Local repositories in $local_repos: $local_count"

# The manifests name the images localhost/copilot-factory/...; IMAGE_REGISTRY names another registry,
# the same one bootstrap/build-images.sh was given.
registry="${IMAGE_REGISTRY:-localhost}"
kubectl kustomize deploy | sed -e "s#/var/lib/copilot-factory/local-repos#$local_repos#" -e "s#localhost/copilot-factory/#$registry/copilot-factory/#g" | kubectl apply -f -
# The node guard's firewall rules first (deploy/node-guard.yaml): without them a session
# could reach the node and the other pods over IPv6, and the node's node port range.
kubectl -n cf-node rollout restart daemonset/cf-node-guard
kubectl -n cf-node rollout status daemonset/cf-node-guard --timeout=120s \
  || { echo "error: the node guard did not come up, so its firewall rules may be missing. See: kubectl -n cf-node logs daemonset/cf-node-guard" >&2; exit 1; }
# Pick up a changed factory.yaml, allowlist or credential.
kubectl -n cf-control rollout restart deploy/cf-api deploy/cf-broker
kubectl -n cf-egress rollout restart deploy/cf-egress
# Each one is waited for, so that one that does not come up does not hide another; rollout.sh says why.
stalled=0
bootstrap/rollout.sh cf-control cf-api 180s || stalled=1
bootstrap/rollout.sh cf-control cf-broker 180s || stalled=1
bootstrap/rollout.sh cf-egress cf-egress 120s || stalled=1
[ "$stalled" -eq 0 ] || { echo "error: not everything came up, so the factory may run the code and settings from before this deploy. Fix what is named above and run this again." >&2; exit 1; }
if $ado && $entra; then echo "azureDevOps.auth is entra: keep bootstrap/ado-token.sh running, or the factory cannot reach Azure DevOps."; fi
echo "Deployed. Run bootstrap/open.sh and open http://localhost:8080 in Windows."
