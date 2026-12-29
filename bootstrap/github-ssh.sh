#!/usr/bin/env bash
# Gives the broker what it needs for git with GitHub over SSH (github.git: ssh
# in factory.yaml): an SSH key of the factory's own, and the host keys of the
# SSH host, pinned. Both are stored only as the Kubernetes Secret
# cf-github-ssh in cf-control. bootstrap/deploy.sh runs this when it is needed;
# run it yourself for a new key or another host.
#
#   bootstrap/github-ssh.sh               keep the key there is (or make the first one), read the host keys again
#   bootstrap/github-ssh.sh --new-key     make a new key; the old one stops working once you take it off GitHub
#   bootstrap/github-ssh.sh --key <file>  use a private key you made yourself (without a passphrase)
#   --host <name> --port <number>         the SSH host, when it is not read right from factory.yaml
#   --yes                                 do not ask whether the host keys that were read are the right ones
set -euo pipefail
cd "$(dirname "$0")/.."

new_key=false
key_file=""
host=""
port=""
yes=false
while [ $# -gt 0 ]; do
  case "$1" in
    --new-key) new_key=true ;;
    --key) key_file="${2:-}"; shift ;;
    --host) host="${2:-}"; shift ;;
    --port) port="${2:-}"; shift ;;
    --yes) yes=true ;;
    *) echo "usage: $0 [--new-key] [--key <private key file>] [--host <name>] [--port <number>] [--yes]" >&2; exit 2 ;;
  esac
  shift
done
for tool in ssh-keygen ssh-keyscan kubectl; do
  command -v "$tool" >/dev/null || { echo "error: $tool is not installed here, and this script needs it" >&2; exit 1; }
done
config="${FACTORY_YAML:-factory.yaml}"
[ -f "$config" ] || { echo "error: no $config. Copy factory.example.yaml and fill it in." >&2; exit 1; }

# The SSH host: github.ssh in factory.yaml, else the host of github.url, else github.com, on port 22.
# Read with what a shell has; --host and --port say it when this reads it wrong.
github_block() { awk '/^github:/ { on = 1; next } on && /^[^[:space:]#]/ { on = 0 } on { sub(/[[:space:]]+#.*$/, ""); print }' "$config"; }
ssh_block() { github_block | awk '/^[[:space:]]+ssh:/ { on = 1; match($0, /^[[:space:]]+/); depth = RLENGTH; print; next } on { match($0, /^[[:space:]]*/); if (RLENGTH <= depth) on = 0; else print }'; }
value_of() { sed -nE "s/.*[{,[:space:]]$1:[[:space:]]*\"?([^\"[:space:],}]+)\"?.*/\1/p" | head -n 1; }
if [ -z "$host" ]; then
  host="$(ssh_block | value_of host)"
  [ -n "$host" ] || host="$(github_block | value_of url | sed -E 's#^https://([^/:]+).*#\1#')"
  [ -n "$host" ] || host="github.com"
fi
[ -n "$port" ] || port="$(ssh_block | value_of port)"
[ -n "$port" ] || port=22
case "$host" in ""|-*|*[!A-Za-z0-9.-]*) echo "error: \"$host\" is not a host name. Give it with --host" >&2; exit 1 ;; esac
case "$port" in ""|*[!0-9]*) echo "error: \"$port\" is not a port number. Give it with --port" >&2; exit 1 ;; esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
chmod 700 "$work"
umask 077

# The key.
stored() { kubectl -n cf-control get secret cf-github-ssh -o "jsonpath={.data.$1}" 2>/dev/null | base64 -d 2>/dev/null; }
made_key=false
if [ -n "$key_file" ]; then
  [ -f "$key_file" ] || { echo "error: no file $key_file" >&2; exit 1; }
  ssh-keygen -y -P "" -f "$key_file" > "$work/key.pub" 2>/dev/null \
    || { echo "error: $key_file is not a private key the broker can use: it has a passphrase, which the broker cannot type, or it is not a private key. Leave --key out and this script makes a key for the factory." >&2; exit 1; }
  cp "$key_file" "$work/key"
  made_key=true
elif ! $new_key && stored key > "$work/key" && [ -s "$work/key" ] && ssh-keygen -y -P "" -f "$work/key" > "$work/key.pub" 2>/dev/null; then
  echo "SSH key: keeping the one the factory has. (--new-key makes another.)"
else
  rm -f "$work/key" "$work/key.pub"
  ssh-keygen -q -t ed25519 -N "" -C "copilot-factory" -f "$work/key"
  made_key=true
  echo "SSH key: made a new one for the factory."
fi

# The host keys: the ones this machine already trusts for the host, else read from the host and shown to you.
lookup="$host"
[ "$port" = 22 ] || lookup="[$host]:$port"
: > "$work/known_hosts"
if [ -f "$HOME/.ssh/known_hosts" ]; then
  ssh-keygen -F "$lookup" -f "$HOME/.ssh/known_hosts" 2>/dev/null | grep -v '^#' > "$work/known_hosts" || true
fi
if [ -s "$work/known_hosts" ]; then
  echo "Host keys of $lookup: taken from your own ~/.ssh/known_hosts, which already trusts them."
  ssh-keygen -lf "$work/known_hosts" | sed 's/^/  /'
else
  ssh-keyscan -T 15 -p "$port" -t ed25519,ecdsa,rsa "$host" 2>/dev/null > "$work/known_hosts" || true
  [ -s "$work/known_hosts" ] || { echo "error: could not read a host key from $host, port $port. If port 22 is closed here, GitHub also answers on ssh.github.com, port 443: set github.ssh in factory.yaml to { host: ssh.github.com, port: 443 }." >&2; exit 1; }
  echo "Host keys of $lookup, as the host gave them just now:"
  ssh-keygen -lf "$work/known_hosts" | sed 's/^/  /'
  echo "Nothing vouches for these yet. Compare them with the fingerprints GitHub publishes"
  echo "(docs.github.com: \"GitHub's SSH key fingerprints\"), or with those your administrator gives for a server of your own."
  if ! $yes; then
    printf 'Are they the same? [y/N] '
    read -r answer
    case "$answer" in y|Y|yes|Yes) ;; *) echo "Nothing was stored." >&2; exit 1 ;; esac
  fi
fi

kubectl -n cf-control create secret generic cf-github-ssh \
  --from-file=key="$work/key" --from-file=key.pub="$work/key.pub" --from-file=known_hosts="$work/known_hosts" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
echo "Stored as the Secret cf-github-ssh in cf-control. The private key is nowhere else."

echo
if $made_key; then echo "Add this public key to the GitHub account the factory works as:"; else echo "The factory's public key, as it should be on your GitHub account:"; fi
echo
echo "  $(cat "$work/key.pub")"
echo
echo "On GitHub: Settings, SSH and GPG keys, New SSH key, as an authentication key."
echo "When the organization uses single sign-on: Configure SSO beside the key, and authorize it for the organization."
