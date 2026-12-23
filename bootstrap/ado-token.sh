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
set -euo pipefail
export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"

# Azure DevOps, as Microsoft Entra ID knows it. The same for every organization.
RESOURCE="499b84ac-1321-427f-aa17-267ca6975798"
EVERY="${ADO_TOKEN_EVERY:-120}"
once=false
[ "${1:-}" = "--once" ] && once=true

command -v az >/dev/null || { echo "error: the Azure CLI (az) is not installed here." >&2; exit 1; }
command -v kubectl >/dev/null || { echo "error: kubectl is not installed here." >&2; exit 1; }

last=""
signed_out=false
while true; do
  if token="$(az account get-access-token --resource "$RESOURCE" --query accessToken -o tsv 2>/dev/null)" && [ -n "$token" ]; then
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
