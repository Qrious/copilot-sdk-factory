import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../../bootstrap/github-ssh.sh");
const keygen = (...args: string[]) => spawnSync("ssh-keygen", args, { encoding: "utf8" });

const PLAIN = "github:\n  git: ssh\n  repos:\n    - { id: web, owner: contoso, repository: web }\n";

/**
 * Runs the script with a stand-in kubectl and ssh-keyscan, and the real
 * ssh-keygen. kubectl keeps what would go into the Secret and gives back the
 * key of an earlier run (`dir`); ssh-keyscan answers with a host key made for
 * the test, or with nothing.
 */
function run(yaml: string, args: string[] = [], { input = "y\n", dir = mkdtempSync(join(tmpdir(), "cf-github-ssh-")), scan = true, knownHosts = "" } = {}) {
  writeFileSync(join(dir, "factory.yaml"), yaml);
  if (!existsSync(join(dir, "host-key"))) keygen("-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host-key"));
  const hostKey = readFileSync(join(dir, "host-key.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
  writeFileSync(join(dir, "kubectl"), [
    "#!/usr/bin/env bash",
    'case "$*" in',
    `  *"get secret cf-github-ssh"*"data.key}"*) [ -f "${dir}/secret/key" ] && base64 < "${dir}/secret/key" ;;`,
    `  *"create secret generic cf-github-ssh"*) mkdir -p "${dir}/secret"; for arg in "$@"; do case "$arg" in --from-file=*) pair="\${arg#--from-file=}"; cp "\${pair#*=}" "${dir}/secret/\${pair%%=*}" ;; esac; done; echo made ;;`,
    "  *apply*) cat > /dev/null ;;",
    "esac",
    "",
  ].join("\n"));
  writeFileSync(join(dir, "ssh-keyscan"), [
    "#!/usr/bin/env bash",
    `echo "$*" >> "${dir}/scan-calls"`,
    scan ? `host="\${@: -1}"; port=22; while [ $# -gt 0 ]; do [ "$1" = -p ] && port="$2"; shift; done; if [ "$port" = 22 ]; then echo "$host ${hostKey}"; else echo "[$host]:$port ${hostKey}"; fi` : "exit 1",
    "",
  ].join("\n"));
  for (const name of ["kubectl", "ssh-keyscan"]) chmodSync(join(dir, name), 0o755);
  if (knownHosts) {
    mkdirSync(join(dir, ".ssh"), { recursive: true });
    writeFileSync(join(dir, ".ssh", "known_hosts"), knownHosts.replace("HOSTKEY", hostKey));
  }
  const result = spawnSync("bash", [script, ...args], { encoding: "utf8", input, env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, FACTORY_YAML: join(dir, "factory.yaml") } });
  const secret = (name: string) => (existsSync(join(dir, "secret", name)) ? readFileSync(join(dir, "secret", name), "utf8") : undefined);
  const scans = existsSync(join(dir, "scan-calls")) ? readFileSync(join(dir, "scan-calls"), "utf8").trim().split("\n") : [];
  return { ...result, dir, secret, scans, hostKey };
}

test("github-ssh: the first run makes a key for the factory, pins the host keys you agreed to, and says what to do with the public key", () => {
  const { status, stdout, stderr, secret, scans, hostKey } = run(PLAIN);
  assert.equal(status, 0, stderr);
  assert.match(secret("key") ?? "", /BEGIN OPENSSH PRIVATE KEY/);
  assert.match(secret("key.pub") ?? "", /^ssh-ed25519 \S+/);
  assert.equal(secret("known_hosts"), `github.com ${hostKey}\n`);
  assert.match(scans[0] ?? "", /-p 22 .*github\.com$/);
  // The public key is shown, the private one never.
  assert.ok(stdout.includes((secret("key.pub") ?? "").trim().split(" ")[1]!));
  assert.ok(!stdout.includes("PRIVATE KEY"));
  assert.match(stdout, /SHA256:/, "the fingerprints are shown before the question");
  assert.match(stdout, /Add this public key to the GitHub account/);
  assert.match(stdout, /single sign-on/);
});

test("github-ssh: host keys nobody agreed to are not stored", () => {
  const { status, stderr, secret } = run(PLAIN, [], { input: "n\n" });
  assert.equal(status, 1);
  assert.match(stderr, /Nothing was stored/);
  assert.equal(secret("key"), undefined);
});

test("github-ssh: host keys this machine already trusts are taken from your own known_hosts, with no question and nothing read from the network", () => {
  const { status, stdout, stderr, secret, scans, hostKey } = run(PLAIN, [], { input: "", knownHosts: "github.com HOSTKEY\nexample.invalid HOSTKEY\n" });
  assert.equal(status, 0, stderr);
  assert.equal(secret("known_hosts"), `github.com ${hostKey}\n`);
  assert.deepEqual(scans, []);
  assert.match(stdout, /taken from your own ~\/\.ssh\/known_hosts/);
});

test("github-ssh: the host and port are read from github.ssh in factory.yaml, in either way of writing it, else from github.url", () => {
  const flow = run("github:\n  url: https://github.example.invalid   # ours\n  git: ssh\n  ssh: { host: ssh.github.com, port: 443 }\n  repos:\n    - { id: web, owner: contoso, repository: web }\nreview:\n  comment: true\n", ["--yes"]);
  assert.equal(flow.status, 0, flow.stderr);
  assert.match(flow.scans[0] ?? "", /-p 443 .*ssh\.github\.com$/);
  assert.match(flow.secret("known_hosts") ?? "", /^\[ssh\.github\.com\]:443 /);
  const block = run("github:\n  git: ssh\n  ssh:\n    host: \"git.example.invalid\"\n    port: 2222 # odd\n  repos:\n    - id: web\n      owner: contoso\n      repository: web\nsessions:\n  port: 9\n", ["--yes"]);
  assert.match(block.scans[0] ?? "", /-p 2222 .*git\.example\.invalid$/);
  const server = run("azureDevOps:\n  organization: https://dev.azure.com/contoso\ngithub:\n  url: https://github.example.invalid/\n  git: ssh\n  repos:\n    - { id: web, owner: contoso, repository: web }\n", ["--yes"]);
  assert.match(server.scans[0] ?? "", /-p 22 .*github\.example\.invalid$/);
  // And said outright when the file is written in a way this does not read.
  const told = run(PLAIN, ["--yes", "--host", "ssh.github.com", "--port", "443"]);
  assert.match(told.scans[0] ?? "", /-p 443 .*ssh\.github\.com$/);
  assert.equal(run(PLAIN, ["--host", "-oProxyCommand=x"]).status, 1);
});

test("github-ssh: a second run keeps the key the factory has, and --new-key makes another", () => {
  const first = run(PLAIN, ["--yes"]);
  const key = first.secret("key.pub");
  const again = run(PLAIN, ["--yes"], { dir: first.dir });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.secret("key.pub"), key);
  assert.match(again.stdout, /keeping the one the factory has/);
  const fresh = run(PLAIN, ["--yes", "--new-key"], { dir: first.dir });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.notEqual(fresh.secret("key.pub"), key);
});

test("github-ssh: a key of your own is used when it has no passphrase, and refused in words when it has one", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-github-ssh-own-"));
  keygen("-q", "-t", "ed25519", "-N", "", "-C", "mine", "-f", join(dir, "open"));
  keygen("-q", "-t", "ed25519", "-N", "a passphrase", "-C", "mine", "-f", join(dir, "locked"));
  const used = run(PLAIN, ["--yes", "--key", join(dir, "open")]);
  assert.equal(used.status, 0, used.stderr);
  assert.equal(used.secret("key"), readFileSync(join(dir, "open"), "utf8"));
  const refused = run(PLAIN, ["--yes", "--key", join(dir, "locked")]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /has a passphrase, which the broker cannot type/);
  assert.equal(refused.secret("key"), undefined);
});

test("github-ssh: a host that gives no key is an error that names the other way in", () => {
  const { status, stderr, secret } = run(PLAIN, ["--yes"], { scan: false });
  assert.equal(status, 1);
  assert.match(stderr, /could not read a host key from github\.com, port 22.*ssh\.github\.com, port 443/);
  assert.equal(secret("key"), undefined);
});
