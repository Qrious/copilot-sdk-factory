import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../../bootstrap/credential.sh");
const deploy = join(import.meta.dirname, "../../bootstrap/deploy.sh");

const GITHUB = "github:\n  repos:\n    - { id: web, owner: contoso, repository: web }\n";
const TYPED = "not-a-real-token";

/**
 * Runs the script with a stand-in kubectl, which keeps every call it gets and
 * what a patch was given on its standard input. `secret: false` is a factory
 * that has no credentials yet.
 */
function run(yaml: string, args: string[], { input = `${TYPED}\n`, secret = true, program = script } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cf-credential-"));
  writeFileSync(join(dir, "factory.yaml"), yaml);
  writeFileSync(join(dir, "kubectl"), [
    "#!/usr/bin/env bash",
    `echo "$*" >> "${dir}/calls"`,
    'case "$*" in',
    `  *"get secret cf-credentials"*) ${secret ? "exit 0" : "exit 1"} ;;`,
    `  *"patch secret cf-credentials"*) cat > "${dir}/patch"; echo patched ;;`,
    "esac",
    "",
  ].join("\n"));
  chmodSync(join(dir, "kubectl"), 0o755);
  const ran = spawnSync("bash", [program, ...args], {
    input, encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, FACTORY_YAML: join(dir, "factory.yaml"), HOME: dir },
  });
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  return { status: ran.status, out: ran.stdout, err: ran.stderr, calls: read("calls"), patch: read("patch") };
}

/** What a patch would put in the Secret: its entries, decoded. */
const entries = (patch: string) => Object.fromEntries(Object.entries((JSON.parse(patch) as { data: Record<string, string> }).data).map(([key, value]) => [key, Buffer.from(value, "base64").toString("utf8")]));

test("one credential is replaced by a patch that names that entry and no other", () => {
  const ran = run(GITHUB, ["github"]);
  assert.equal(ran.status, 0, ran.err);
  assert.deepEqual(entries(ran.patch), { "github-token": TYPED });
  assert.match(ran.calls, /-n cf-control patch secret cf-credentials --type merge/);
  // The Secret is patched, never made again: making it again would drop the others.
  assert.ok(!ran.calls.includes("create secret") && !ran.calls.includes("apply") && !ran.calls.includes("delete"), ran.calls);
  assert.match(ran.out, /The other credentials are as they were/);
});

test("the credential is on no command line and in nothing the script prints", () => {
  const ran = run(GITHUB, ["github"]);
  const encoded = Buffer.from(TYPED).toString("base64");
  for (const text of [ran.calls, ran.out, ran.err]) assert.ok(!text.includes(TYPED) && !text.includes(encoded), text);
});

test("each name is its own entry of the Secret", () => {
  const names = { github: "github-token", copilot: "copilot-github-token", "azure-devops": "ado-pat", sonarqube: "sonarqube-token" };
  for (const [name, key] of Object.entries(names)) {
    const ran = run(`azureDevOps:\n  organization: contoso\n${GITHUB}`, [name]);
    assert.equal(ran.status, 0, ran.err);
    assert.deepEqual(Object.keys(entries(ran.patch)), [key], name);
  }
});

test("a long token is stored whole, on one line", () => {
  const long = "x".repeat(300);
  const ran = run(GITHUB, ["copilot"], { input: `${long}\n` });
  assert.equal(ran.status, 0, ran.err);
  assert.equal(entries(ran.patch)["copilot-github-token"], long);
  assert.ok(!ran.patch.includes("\n"));
});

test("the GitHub token is asked for with the permissions it needs: no Contents when git goes over SSH", () => {
  assert.match(run(GITHUB, ["github"]).out, /Contents read & write/);
  const ssh = run("github:\n  git: ssh\n  repos:\n    - { id: web, owner: contoso, repository: web }\n", ["github"]);
  assert.match(ssh.out, /Pull requests read & write, Actions read; git itself goes over SSH/);
  assert.ok(!ssh.out.includes("Contents"));
});

test("nothing typed leaves the credential as it was", () => {
  const ran = run(GITHUB, ["github"], { input: "\n" });
  assert.equal(ran.status, 1);
  assert.match(ran.err, /nothing was typed, so the credential is left as it was/);
  assert.equal(ran.patch, "");
});

test("with azureDevOps.auth: entra there is no PAT to replace, and it says where the token comes from", () => {
  const ran = run("azureDevOps:\n  organization: contoso\n  auth: entra\n", ["azure-devops"]);
  assert.equal(ran.status, 1);
  assert.match(ran.err, /azureDevOps\.auth is entra, so the factory uses no PAT.*bootstrap\/ado-token\.sh/);
  assert.equal(ran.patch, "");
});

test("a factory without credentials yet is sent to the deploy script, which asks for all of them", () => {
  const ran = run(GITHUB, ["github"], { secret: false });
  assert.equal(ran.status, 1);
  assert.match(ran.err, /no credentials yet.*Run bootstrap\/deploy\.sh/);
  assert.equal(ran.patch, "");
});

test("a name that is no credential is refused with the names there are", () => {
  const ran = run(GITHUB, ["gitlab"]);
  assert.equal(ran.status, 2);
  assert.match(ran.err, /github \| copilot \| azure-devops \| sonarqube/);
  assert.equal(ran.calls, "");
});

test("deploy.sh refuses --credential with a name that is no credential before it applies anything", () => {
  for (const args of [["--credential", "gitlab"], ["--credential=gitlab"], ["--credential"]]) {
    const ran = run(GITHUB, args, { program: deploy });
    assert.equal(ran.status, 2, args.join(" "));
    assert.match(ran.err, /--credential github\|copilot\|azure-devops\|sonarqube/);
    assert.equal(ran.calls, "");
  }
});
