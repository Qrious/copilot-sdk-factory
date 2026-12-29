#!/usr/bin/env bash
# Replaces one of the factory's credentials and leaves the others as they are.
#
#   bootstrap/credential.sh github         the token for the repositories on GitHub
#   bootstrap/credential.sh copilot        the GitHub token for Copilot
#   bootstrap/credential.sh azure-devops   the Azure DevOps PAT
#   bootstrap/credential.sh sonarqube      the SonarQube user token
#
# The credential is typed here and stored only in the Kubernetes Secret
# cf-credentials in cf-control. It is not put on a command line. The services
# read their credentials when they start: bootstrap/deploy.sh --credential
# <name> runs this and then restarts them.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() { echo "usage: $0 github | copilot | azure-devops | sonarqube" >&2; exit 2; }
[ $# -eq 1 ] || usage

config="${FACTORY_YAML:-factory.yaml}"
[ -f "$config" ] || { echo "error: no $config. Copy factory.example.yaml and fill it in." >&2; exit 1; }
says() { grep -Eq "$1" "$config"; }

case "$1" in
  github)
    key=github-token
    if says '^[[:space:]]+git:[[:space:]]*"?ssh"?[[:space:]]*(#.*)?$'; then
      ask="GitHub token for the repositories under github in factory.yaml (a fine-grained token for those repositories: Pull requests read & write, Actions read; git itself goes over SSH):"
    else
      ask="GitHub token for the repositories under github in factory.yaml (a fine-grained token for those repositories: Contents read & write, Pull requests read & write, Actions read):"
    fi
    ;;
  copilot)
    key=copilot-github-token
    ask="GitHub token for Copilot:"
    ;;
  azure-devops)
    key=ado-pat
    if says '^[[:space:]]+auth:[[:space:]]*"?entra"?[[:space:]]*(#.*)?$'; then
      echo "error: azureDevOps.auth is entra, so the factory uses no PAT. Its token comes from your az sign-in: bootstrap/ado-token.sh keeps it fresh." >&2
      exit 1
    fi
    ask="Azure DevOps PAT (scopes: Work Items read & write, Code read & write, Packaging read; Build read for feedback.builds):"
    ;;
  sonarqube)
    key=sonarqube-token
    ask="SonarQube user token, with Browse permission on the projects:"
    ;;
  *) usage ;;
esac

kubectl -n cf-control get secret cf-credentials >/dev/null 2>&1 \
  || { echo "error: the factory has no credentials yet, so there is none to replace. Run bootstrap/deploy.sh, which asks for all of them." >&2; exit 1; }

echo "$ask"
read -rs value || true
echo
[ -n "$value" ] || { echo "error: nothing was typed, so the credential is left as it was" >&2; exit 1; }

# A merge patch changes this one entry of the Secret. It goes to kubectl on its
# standard input, so the credential is not in any process's arguments.
printf '{"data":{"%s":"%s"}}' "$key" "$(printf '%s' "$value" | base64 | tr -d '\n')" \
  | kubectl -n cf-control patch secret cf-credentials --type merge --patch-file /dev/stdin >/dev/null
unset value
echo "Stored: $key in cf-credentials. The other credentials are as they were."
