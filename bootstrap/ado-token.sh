#!/usr/bin/env bash
# Keeps the factory's Azure DevOps sign-in fresh, for azureDevOps.auth: entra.
#
# Some organizations refuse personal access tokens through a conditional
# access policy (error VS403463). A Microsoft Entra ID token from your own
# sign-in is accepted. This script asks the Azure CLI for one and puts it in
# the Secret the broker reads (cf-ado-token in cf-control). A token lasts
# about an hour, so leave this running: it looks every two minutes and writes
# a new one when the CLI has one.
#
#   bootstrap/ado-token.sh          keep it fresh until stopped
#   bootstrap/ado-token.sh --once   write one token and stop
#
# The token goes from the CLI to the Secret and nowhere else: it is not
# printed, not written to a file and not put on a command line.
#
# Run it as yourself, or with sudo from your own account when kubectl needs
# that here. The Azure CLI's sign-in is always yours, never root's.
set -euo pipefail

command -v az >/dev/null || { echo "error: the Azure CLI (az) is not installed here." >&2; exit 1; }
command -v kubectl >/dev/null || { echo "error: kubectl is not installed here." >&2; exit 1; }

# The Azure CLI keeps a sign-in per user. Under sudo, root has none, so az runs as the person who called sudo.
az_as=()
if [ "$(id -u)" -eq 0 ]; then
  [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ] || { echo "error: run this as yourself or with sudo from your own account, not in a root shell: the Azure CLI's sign-in is yours." >&2; exit 1; }
  az_as=(sudo -u "$SUDO_USER" -H)
fi

# k3s's kubectl reads the cluster's own config, which only root may read, unless it is told otherwise.
# Your copy of it (made by wsl-setup.sh) is used when there is one.
if [ -z "${KUBECONFIG:-}" ] && [ "$(id -u)" -ne 0 ] && [ -r "$HOME/.kube/config" ]; then export KUBECONFIG="$HOME/.kube/config"; fi
kubectl -n cf-control get deploy/cf-broker >/dev/null 2>&1 || {
  echo "error: kubectl cannot reach the factory in the cluster from this account." >&2
  echo "       Either run this with sudo (az is then still run as you), or give yourself the cluster's config:" >&2
  echo "         mkdir -p ~/.kube && sudo cat /etc/rancher/k3s/k3s.yaml > ~/.kube/config && chmod 600 ~/.kube/config" >&2
  exit 1
}

# Azure DevOps, as Microsoft Entra ID knows it. The same for every organization.
RESOURCE="499b84ac-1321-427f-aa17-267ca6975798"
EVERY="${ADO_TOKEN_EVERY:-120}"
once=false
[ "${1:-}" = "--once" ] && once=true


last=""
signed_out=false
while true; do
  if token="$(${az_as[@]+"${az_as[@]}"} az account get-access-token --resource "$RESOURCE" --query accessToken -o tsv 2>/dev/null)" && [ -n "$token" ]; then
    if $signed_out; then echo "$(date +%H:%M) Signed in again."; signed_out=false; fi
    # Compared by its hash, so that the token itself is held no longer than needed.
    mark="$(printf %s "$token" | sha256sum | cut -c1-16)"
    if [ "$mark" != "$last" ]; then
      printf %s "$token" | kubectl -n cf-control create secret generic cf-ado-token --from-file=token=/dev/stdin --dry-run=client -o yaml | kubectl apply -f - >/dev/null
      last="$mark"
      echo "$(date +%H:%M) A new Azure DevOps token is with the broker."
    fi
    unset token
  else
    # Said once, not every two minutes. The sign-in is yours to do: it may ask for a second factor.
    if ! $signed_out; then
      echo "$(date +%H:%M) The Azure CLI has no valid sign-in, so the factory cannot reach Azure DevOps once its token runs out." >&2
      echo "       Sign in from another terminal, then this goes on by itself:" >&2
      echo "         az login --scope $RESOURCE/.default" >&2
      signed_out=true
    fi
    $once && exit 1
  fi
  $once && exit 0
  sleep "$EVERY"
done
