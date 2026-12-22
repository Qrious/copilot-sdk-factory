#!/usr/bin/env bash
# Checks the certificate authorities an operator trusts for NuGet package
# signatures, and writes them as PEM for the session pods' ConfigMap.
#
#   bootstrap/signing-certs.sh <from> <to>   reads <from>/*.crt|cer|pem, writes <to>/*.crt
#
# A missing or empty <from> is fine: nothing is trusted then. Everything else
# that is not a certificate authority is an error, before it reaches a cluster.
set -euo pipefail
from="${1:?usage: $0 <from> <to>}"
to="${2:?usage: $0 <from> <to>}"
mkdir -p "$to"
fail() { echo "error: $1" >&2; exit 1; }

subjects=" "
count=0
for file in "$from"/*; do
  [ -e "$file" ] || continue
  case "$file" in
    */README.md) continue ;;
    *.crt|*.cer|*.pem) ;;
    *) fail "$file is not a .crt, .cer or .pem file" ;;
  esac
  if grep -aq "PRIVATE KEY" "$file"; then fail "$file holds a private key; only the public certificate belongs here"; fi
  [ "$(grep -ac "BEGIN CERTIFICATE" "$file" || true)" -le 1 ] || fail "$file holds more than one certificate; put each in its own file"
  name="$(basename "${file%.*}").crt"
  [ ! -e "$to/$name" ] || fail "two files in $from are named ${name%.crt}; give each its own name"
  if ! openssl x509 -in "$file" -out "$to/$name" 2>/dev/null && ! openssl x509 -inform der -in "$file" -out "$to/$name" 2>/dev/null; then
    fail "$file is not a certificate (PEM or DER)"
  fi
  openssl x509 -in "$to/$name" -noout -text | grep -q "CA:TRUE" || fail "$file is not a certificate authority (CA:TRUE); use the authority that issued the signing certificate"
  subjects="$subjects$(openssl x509 -in "$to/$name" -noout -subject_hash) "
  count=$((count + 1))
done

for cert in "$to"/*.crt; do
  [ -f "$cert" ] || continue
  # By name, which every openssl can do; the runner checks the keys as well.
  case "$subjects" in
    *" $(openssl x509 -in "$cert" -noout -issuer_hash) "*) ;;
    *) fail "$(basename "$cert") is an intermediate authority without its root; add the root certificate to $from as well" ;;
  esac
  echo "Trusting for package signatures: $(openssl x509 -in "$cert" -noout -subject)"
  openssl x509 -in "$cert" -noout -fingerprint -sha256 -enddate | sed 's/^/  /'
  openssl x509 -in "$cert" -noout -checkend 0 >/dev/null || echo "  warning: this certificate has expired" >&2
done
echo "Package-signing authorities: $count"
