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
#   bootstrap/ado-token.sh                      keep it fresh until stopped
#   bootstrap/ado-token.sh --once               write one token and stop
#   bootstrap/ado-token.sh --account <sign-in>  take the token of this account only
#
# The Azure CLI can be signed in with more than one account. Without
# --account (or ADO_ACCOUNT) the token is that of the CLI's current account,
# whichever that is at the moment. With it, the token is asked for that
# account, and when the CLI has no sign-in for it nothing is written: the
# factory never goes on as somebody else.
#
# The CLI keeps one account per subscription, so two accounts that see the
# same subscriptions push each other out with every az login. Give the
# factory's account its own folder then (AZURE_CONFIG_DIR, for az login and
# for this script alike).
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
  # sudo drops the environment; the folder of the sign-in has to come along.
  [ -n "${AZURE_CONFIG_DIR:-}" ] && az_as+=(env "AZURE_CONFIG_DIR=$AZURE_CONFIG_DIR")
fi
run_az() { ${az_as[@]+"${az_as[@]}"} az "$@"; }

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
account="${ADO_ACCOUNT:-}"
usage() { echo "usage: $0 [--once] [--account <sign-in name>]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --once) once=true ;;
    --account) [ $# -ge 2 ] || usage; account="$2"; shift ;;
    --account=*) account="${1#--account=}" ;;
    *) usage ;;
  esac
  shift
done
case "$account" in *[[:space:]]*) echo "error: the account is a sign-in name, such as you@contoso.example, without spaces." >&2; exit 2 ;; esac

lower() { printf %s "$1" | tr '[:upper:]' '[:lower:]'; }

# The Azure CLI's sign-ins, one line per subscription (or per tenant, for an account without one): its id,
# whose it is, whether it is the current one (the CLI writes True or False), its tenant and that account's own tenant.
entries() { run_az account list --query "[].[id, user.name, isDefault, tenantId, homeTenantId]" -o tsv 2>/dev/null; }

# The entry to ask the named account's token from. A token is asked per entry: it is that entry's account's,
# from that entry's tenant. So the current entry when it is this account's (az account set picks it), else one
# in the account's own tenant, else any of its entries.
entry_of() {
  local want id name current tenant home fallback=""
  want="$(lower "$1")"
  while IFS=$'\t' read -r id name current tenant home; do
    [ "$(lower "$name")" = "$want" ] || continue
    if [ "$(lower "$current")" = true ]; then printf %s "$id"; return 0; fi
    if [ -z "$fallback" ] || [ "$tenant" = "$home" ]; then fallback="$id"; fi
  done < <(entries)
  printf %s "$fallback"
}

# Who is signed in, for a message: every account once.
signed_in() { entries | cut -f2 | sort -u | paste -sd, - | sed 's/,/, /g' || true; }

last=""
problem=""
while true; do
  from=()
  who="$account"
  now=""
  if [ -n "$account" ]; then
    entry="$(entry_of "$account")"
    if [ -n "$entry" ]; then from=(--subscription "$entry"); else now=account; fi
  fi
  if [ -z "$now" ] && token="$(run_az account get-access-token ${from[@]+"${from[@]}"} --resource "$RESOURCE" --query accessToken -o tsv 2>/dev/null)" && [ -n "$token" ]; then
    if [ -n "$problem" ]; then echo "$(date +%H:%M) Signed in again."; problem=""; fi
    # Compared by its hash, so that the token itself is held no longer than needed.
    mark="$(printf %s "$token" | sha256sum | cut -c1-16)"
    if [ "$mark" != "$last" ]; then
      printf %s "$token" | kubectl -n cf-control create secret generic cf-ado-token --from-file=token=/dev/stdin --dry-run=client -o yaml | kubectl apply -f - >/dev/null
      last="$mark"
      # Whose token it is, so that a wrong account is seen here and not on a pull request.
      [ -n "$who" ] || who="$(run_az account show --query user.name -o tsv 2>/dev/null || true)"
      echo "$(date +%H:%M) A new Azure DevOps token is with the broker${who:+, for $who}."
    fi
    unset token
  else
    [ -n "$now" ] || now=signed-out
    # Said once, not every two minutes. The sign-in is yours to do: it may ask for a second factor.
    if [ "$now" != "$problem" ]; then
      if [ "$now" = account ]; then
        others="$(signed_in)"
        echo "$(date +%H:%M) The Azure CLI has no sign-in for $account, so no token is written and the factory cannot reach Azure DevOps once its token runs out." >&2
        echo "       Signed in here: ${others:-nobody}. No other account's token is used in its place." >&2
        echo "       Sign in as $account from another terminal, then this goes on by itself:" >&2
        echo "         az login --scope $RESOURCE/.default" >&2
        echo "       If signing in as one account signs the other out, they see the same subscriptions. Give this one" >&2
        echo "       its own folder: set AZURE_CONFIG_DIR (for example to ~/.azure-factory) for az login and for this script." >&2
      else
        echo "$(date +%H:%M) The Azure CLI has no valid sign-in${account:+ for $account}, so the factory cannot reach Azure DevOps once its token runs out." >&2
        echo "       Sign in${account:+ as $account} from another terminal, then this goes on by itself:" >&2
        echo "         az login --scope $RESOURCE/.default" >&2
      fi
      problem="$now"
    fi
    $once && exit 1
  fi
  $once && exit 0
  sleep "$EVERY"
done
