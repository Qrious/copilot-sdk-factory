#!/usr/bin/env bash
# Makes the certificate the broker's feed proxy presents for the Azure
# Artifacts host names, and the certificate authority session pods trust for it.
#
#   bootstrap/feed-proxy-cert.sh <dir>   writes <dir>/ca.crt, <dir>/tls.crt, <dir>/tls.key
#
# The authority can only vouch for pkgs.dev.azure.com and *.pkgs.visualstudio.com
# (a name constraint that TLS clients enforce), and its private key is deleted
# as soon as the one certificate is signed, so nothing can mint another. To
# rotate, make a new pair: deploy.sh --rotate-feed-cert.
set -euo pipefail
dir="${1:?usage: $0 <dir>}"
mkdir -p "$dir"
key="$(mktemp)"
trap 'rm -f "$key" "$dir/tls.csr" "$dir/ext.cnf" "$dir/ca.srl"' EXIT

openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=Copilot Factory feed proxy CA" \
  -keyout "$key" -out "$dir/ca.crt" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "nameConstraints=critical,permitted;DNS:pkgs.dev.azure.com,permitted;DNS:pkgs.visualstudio.com" 2>/dev/null

openssl req -newkey rsa:2048 -nodes -subj "/CN=pkgs.dev.azure.com" -keyout "$dir/tls.key" -out "$dir/tls.csr" 2>/dev/null
cat > "$dir/ext.cnf" <<'CNF'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:pkgs.dev.azure.com,DNS:*.pkgs.visualstudio.com
CNF
openssl x509 -req -in "$dir/tls.csr" -CA "$dir/ca.crt" -CAkey "$key" -CAcreateserial -days 825 \
  -extfile "$dir/ext.cnf" -out "$dir/tls.crt" 2>/dev/null
openssl verify -CAfile "$dir/ca.crt" "$dir/tls.crt" >/dev/null
