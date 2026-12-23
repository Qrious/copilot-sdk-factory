#!/usr/bin/env bash
# Restores a signed package in the session image with verification on, before
# and after its authority is opted in. Needs Docker and a built runner image;
# no cluster. The authorities and packages are made on the spot and thrown away.
#
#   e2e/nuget-signing.sh                                 uses localhost/copilot-factory/runner:dev
#   IMAGE=localhost/copilot-factory/runner:x e2e/nuget-signing.sh
#   OFFLINE=1 e2e/nuget-signing.sh   no timestamp, and no package from nuget.org
#
# What it does not cover: Sysbox, a real private feed, a real company authority.
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE="${IMAGE:-localhost/copilot-factory/runner:dev}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
chmod 777 "$WORK"

echo "== A signed package"
# As root in a container of its own: signing needs a trusted authority too.
docker run --rm -u 0 -e OFFLINE="${OFFLINE:-}" -v "$WORK:/t" -w /t --entrypoint bash "$IMAGE" -euo pipefail -c '
  mkdir pki signing feed public src
  authority() { openssl req -x509 -newkey rsa:3072 -nodes -days 2 -subj "/CN=$1" -keyout "pki/$2.key" -out "pki/$2.crt" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null; }
  authority "Example Signing Root" root
  authority "Example TLS Proxy" tls
  openssl req -newkey rsa:3072 -nodes -subj "/CN=Example Signer" -keyout pki/leaf.key -out pki/leaf.csr 2>/dev/null
  printf "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=codeSigning\n" > pki/leaf.ext
  openssl x509 -req -in pki/leaf.csr -CA pki/root.crt -CAkey pki/root.key -CAcreateserial -days 1 -extfile pki/leaf.ext -out pki/leaf.crt 2>/dev/null
  openssl pkcs12 -export -inkey pki/leaf.key -in pki/leaf.crt -certfile pki/root.crt -passout pass:test -out pki/leaf.pfx
  cp pki/root.crt /var/lib/factory-trust/objsign-ca-bundle.pem
  echo "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework><PackageId>Example.Signed</PackageId></PropertyGroup></Project>" > src/Signed.csproj
  dotnet pack src -o feed -v q | grep -i error || true
  stamp=(--timestamper http://timestamp.digicert.com)
  if [ -n "$OFFLINE" ]; then stamp=(); else curl -fsSL -o public/newtonsoft.json.13.0.3.nupkg https://api.nuget.org/v3-flatcontainer/newtonsoft.json/13.0.3/newtonsoft.json.13.0.3.nupkg; fi
  dotnet nuget sign feed/*.nupkg --certificate-path pki/leaf.pfx --certificate-password test "${stamp[@]}" > sign.log 2>&1 || { cat sign.log; exit 1; }
  openssl x509 -in pki/leaf.crt -outform der | sha256sum | cut -d" " -f1 > signer
  rm pki/*.key pki/*.pfx
  chmod -R a+rX .'

# In a session image, as the unprivileged user and without a network: the
# runner's own code, then a restore with every installed SDK that accepts only
# the trusted author.
restore() { # <what> <signing folder> <tls folder> <ok|NU3018>
  echo "== $1"
  docker run --rm --network none -e EXPECT="$4" -e FACTORY_NUGET_SIGNING_CA_DIR="$2" -e FACTORY_EXTRA_CA_DIR="$3" -v "$WORK:/t:ro" --entrypoint bash "$IMAGE" -euo pipefail -c '
    [ "$(id -u)" != 0 ]
    sums() { sha256sum /usr/share/dotnet/sdk/*/trustedroots/*.pem; }
    before="$(sums)"
    cd /app
    node --input-type=module -e "
      import { trustPackageSigning } from \"/app/apps/runner/src/signingTrust.ts\";
      import { trustFactoryAuthority } from \"/app/apps/runner/src/trust.ts\";
      trustFactoryAuthority();
      console.log(\"runner:\", JSON.stringify(trustPackageSigning() ?? \"nothing opted in\"));"
    if [ -f /tmp/factory-ca-bundle.pem ]; then export SSL_CERT_FILE=/tmp/factory-ca-bundle.pem; fi
    for sdk in $(dotnet --list-sdks | cut -d" " -f1); do
      dir="$(mktemp -d)"; cd "$dir"
      echo "{\"sdk\":{\"version\":\"$sdk\",\"rollForward\":\"disable\"}}" > global.json
      echo "<configuration><config><add key=\"signatureValidationMode\" value=\"require\" /></config><packageSources><clear /><add key=\"local\" value=\"/t/feed\" /></packageSources><trustedSigners><author name=\"example\"><certificate fingerprint=\"$(cat /t/signer)\" hashAlgorithm=\"SHA256\" allowUntrustedRoot=\"false\" /></author></trustedSigners></configuration>" > nuget.config
      echo "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include=\"Example.Signed\" Version=\"1.0.0\" /></ItemGroup></Project>" > app.csproj
      code=0; NUGET_PACKAGES="$dir/packages" dotnet restore > log 2>&1 || code=$?
      if [ "$EXPECT" = ok ]; then
        if [ "$code" != 0 ] || grep -qE "NU30(18|28|37|42)" log; then cat log; exit 1; fi
      elif [ "$code" = 0 ] || ! grep -q "$EXPECT" log; then
        cat log; exit 1
      fi
      echo "ok   SDK $sdk: restore exit $code, expected $EXPECT"
      if ls /t/public/*.nupkg >/dev/null 2>&1; then
        # In a folder of its own, away from the nuget.config above.
        plain="$(mktemp -d)"; cp global.json "$plain"; cd "$plain"
        dotnet nuget verify --all -v n /t/public/*.nupkg > verify 2>&1 || { cat verify; exit 1; }
        grep "certificate bundle at" verify
        echo "ok   SDK $sdk: a package signed by public authorities (nuget.org) verifies"
      fi
    done
    [ "$before" = "$(sums)" ]
    echo "ok   the SDK trust files are unchanged"'
}
mkdir "$WORK/none" "$WORK/tls"
cp "$WORK/pki/root.crt" "$WORK/signing/"
cp "$WORK/pki/tls.crt" "$WORK/pki/root.crt" "$WORK/tls/"
# Side by side, each in its own container; the output is shown in order.
restore "Nothing opted in: refused" /t/none /t/none NU3018 > "$WORK/1.log" 2>&1 & one=$!
restore "The same authority, trusted for TLS only: refused" /t/none /t/tls NU3018 > "$WORK/2.log" 2>&1 & two=$!
restore "Opted in: restored" /t/signing /t/none ok > "$WORK/3.log" 2>&1 & three=$!
status=0
for pid in $one $two $three; do wait "$pid" || status=1; done
cat "$WORK"/[123].log
[ "$status" = 0 ] || { echo "== Failed"; exit 1; }
echo "== Passed"
