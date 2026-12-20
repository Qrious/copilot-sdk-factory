#!/usr/bin/env bash
# One-time setup inside WSL2 (Ubuntu): k3s, Sysbox, and Sysbox registered as a
# runtime in k3s's containerd. Run as your own user; it asks for sudo.
#
# NOT YET RUN ON WSL2. This is spike S1 from docs/design.md. The Sysbox steps
# follow what k3s and Sysbox document for Ubuntu servers; the WSL2
# kernel is a different kernel and may lack something Sysbox needs. If a step
# fails, stop there and keep the output.
set -euo pipefail

K3S_VERSION="${K3S_VERSION:-v1.36.5+k3s1}"
SYSBOX_VERSION="${SYSBOX_VERSION:-0.7.1}"
SYSBOX_SHA256_AMD64="9d6d5484f980d0a17f86c492c1262015c2afb66280bdb97215b79fde6a0261c5"

say() { printf '\n== %s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(uname -m)" = "x86_64" ] || fail "this script pins the amd64 Sysbox package; found $(uname -m)"
grep -qi microsoft /proc/version || fail "this does not look like WSL (run it inside your WSL2 distribution)"
[ "$(ps -p 1 -o comm=)" = "systemd" ] || fail "systemd is not running. Add to /etc/wsl.conf:

[boot]
systemd=true

then run 'wsl --shutdown' in Windows and start WSL again."

say "Packages Sysbox needs"
sudo apt-get update
sudo apt-get install -y curl jq fuse3 rsync iptables apparmor

say "k3s ${K3S_VERSION}"
# Traefik and ServiceLB are left out: nothing is served outside the machine.
if ! command -v k3s >/dev/null; then
  curl -sfL https://get.k3s.io -o /tmp/k3s-install.sh
  sudo INSTALL_K3S_VERSION="${K3S_VERSION}" INSTALL_K3S_EXEC="--disable traefik --disable servicelb" sh /tmp/k3s-install.sh
fi
mkdir -p "$HOME/.kube"
sudo cat /etc/rancher/k3s/k3s.yaml > "$HOME/.kube/config"
chmod 600 "$HOME/.kube/config"

say "Sysbox ${SYSBOX_VERSION}"
if [ "$(dpkg-query -W -f='${Version}' sysbox-ce 2>/dev/null || true)" != "${SYSBOX_VERSION}.linux" ]; then
  deb="sysbox-ce_${SYSBOX_VERSION}.linux_amd64.deb"
  curl -fL "https://github.com/nestybox/sysbox/releases/download/v${SYSBOX_VERSION}/${deb}" -o "/tmp/${deb}"
  echo "${SYSBOX_SHA256_AMD64}  /tmp/${deb}" | sha256sum -c -
  sudo apt-get install -y "/tmp/${deb}"
fi

# A container's first mounts cannot be remounted read-write under Sysbox, but
# they can be unmounted unless this is set.
sudo mkdir -p /etc/systemd/system/sysbox-fs.service.d
sudo tee /etc/systemd/system/sysbox-fs.service.d/10-copilot-factory.conf >/dev/null <<'UNIT'
[Service]
ExecStart=
ExecStart=/usr/bin/sysbox-fs --allow-immutable-unmounts=false
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now sysbox sysbox-mgr sysbox-fs
sudo systemctl restart sysbox-fs

say "Register sysbox-runc in k3s's containerd"
template=/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl
sudo mkdir -p "$(dirname "$template")"
sudo tee "$template" >/dev/null <<'TOML'
{{ template "base" . }}

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.'sysbox-runc']
  runtime_type = "io.containerd.runc.v2"

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.'sysbox-runc'.options]
  BinaryName = "/usr/bin/sysbox-runc"
  SystemdCgroup = {{ .SystemdCgroup }}
TOML
sudo systemctl restart k3s
kubectl wait node --all --for=condition=Ready --timeout=150s
sudo grep -q "runtimes.'sysbox-runc'" /var/lib/rancher/k3s/agent/etc/containerd/config.toml \
  || fail "containerd did not pick up the sysbox-runc runtime (has k3s changed its template name?)"

say "Try a Sysbox pod"
kubectl apply -f - <<'YAML'
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: sysbox-runc
handler: sysbox-runc
YAML
kubectl delete pod cf-sysbox-check --ignore-not-found
kubectl run cf-sysbox-check --image=busybox:1.37 --restart=Never \
  --overrides='{"spec":{"runtimeClassName":"sysbox-runc","hostUsers":false}}' -- sh -c 'id; cat /proc/self/uid_map'
if kubectl wait pod/cf-sysbox-check --for=jsonpath='{.status.phase}'=Succeeded --timeout=120s; then
  kubectl logs cf-sysbox-check
  kubectl delete pod cf-sysbox-check
  say "Sysbox works here. Next: bootstrap/build-images.sh, then bootstrap/deploy.sh"
else
  kubectl describe pod cf-sysbox-check | tail -20
  fail "the Sysbox test pod did not run. This is the open question of spike S1; see docs/design.md for the fallbacks."
fi
