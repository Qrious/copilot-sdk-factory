import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../../bootstrap/ado-token.sh");

/** One sign-in of the stand-in Azure CLI, as `az account list` has it. */
interface Entry { id: string; user: string; current?: boolean; tenant?: string; home?: string }

const WORK = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

/**
 * Runs the script once with a stand-in az and kubectl. az answers from
 * `entries` (a token names the entry it was asked from, "current" without
 * one), kubectl keeps what would go into the Secret.
 */
function run(entries: Entry[], args: string[] = [], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cf-ado-token-"));
  // Tab separated, True and False, as the CLI writes them.
  writeFileSync(join(dir, "entries"), entries.map((e) => [e.id, e.user, e.current ? "True" : "False", e.tenant ?? WORK, e.home ?? WORK].join("\t")).join("\n") + (entries.length ? "\n" : ""));
  writeFileSync(join(dir, "az"), [
    "#!/usr/bin/env bash",
    `echo "$*" >> "${dir}/az-calls"`,
    'case "$*" in',
    `  "account list"*) cat "${dir}/entries" ;;`,
    `  "account show"*) awk -F'\\t' '$3 == "True" { print $2 }' "${dir}/entries" ;;`,
    '  "account get-access-token --subscription "*) echo "token-from-$4" ;;',
    `  "account get-access-token"*) grep -q True "${dir}/entries" || exit 1; echo token-from-current ;;`,
    "esac",
    "",
  ].join("\n"));
  writeFileSync(join(dir, "kubectl"), [
    "#!/usr/bin/env bash",
    'case "$*" in',
    `  *"create secret"*) cat > "${dir}/secret"; echo made ;;`,
    "  *apply*) cat > /dev/null ;;",
    "esac",
    "",
  ].join("\n"));
  for (const name of ["az", "kubectl"]) chmodSync(join(dir, name), 0o755);
  const result = spawnSync("bash", [script, "--once", ...args], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, KUBECONFIG: join(dir, "kubeconfig"), ...env } });
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  return { ...result, secret: read("secret"), az: read("az-calls").trim().split("\n") };
}

const tokenCalls = (az: string[]) => az.filter((call) => call.startsWith("account get-access-token"));

test("ado token: without an account it is the token of the CLI's current sign-in, and it says whose", () => {
  const { status, stdout, secret, az } = run([{ id: "sub-a", user: "you@contoso.example", current: true }, { id: "sub-b", user: "admin@contoso.example" }]);
  assert.equal(status, 0);
  assert.equal(secret, "token-from-current");
  assert.match(tokenCalls(az)[0]!, /^account get-access-token --resource /);
  assert.match(stdout, /A new Azure DevOps token is with the broker, for you@contoso\.example\./);
});

test("ado token: with an account the token is asked from that account's sign-in, not the current one", () => {
  const { status, stdout, secret, az } = run([{ id: "sub-a", user: "you@contoso.example", current: true }, { id: "sub-b", user: "admin@contoso.example" }], ["--account", "admin@contoso.example"]);
  assert.equal(status, 0);
  assert.equal(secret, "token-from-sub-b");
  assert.deepEqual(tokenCalls(az).map((call) => call.split(" ").slice(0, 4).join(" ")), ["account get-access-token --subscription sub-b"]);
  assert.match(stdout, /for admin@contoso\.example\./);
});

test("ado token: the account's name is matched whatever its case, and ADO_ACCOUNT names it as well", () => {
  const entries = [{ id: "sub-a", user: "you@contoso.example", current: true }, { id: "sub-b", user: "Admin@Contoso.example" }];
  assert.equal(run(entries, ["--account=ADMIN@contoso.example"]).secret, "token-from-sub-b");
  assert.equal(run(entries, [], { ADO_ACCOUNT: "admin@contoso.example" }).secret, "token-from-sub-b");
  assert.equal(run(entries, ["--account", "you@contoso.example"], { ADO_ACCOUNT: "admin@contoso.example" }).secret, "token-from-sub-a");
});

test("ado token: of an account's several sign-ins it takes the current one, else one in the account's own tenant", () => {
  const guest = { id: "sub-guest", user: "admin@contoso.example", tenant: OTHER };
  const home = { id: "sub-home", user: "admin@contoso.example" };
  assert.equal(run([{ id: "sub-a", user: "you@contoso.example", current: true }, guest, home], ["--account", "admin@contoso.example"]).secret, "token-from-sub-home");
  assert.equal(run([{ id: "sub-a", user: "you@contoso.example" }, { ...guest, current: true }, home], ["--account", "admin@contoso.example"]).secret, "token-from-sub-guest");
  assert.equal(run([{ id: "sub-a", user: "you@contoso.example", current: true }, guest], ["--account", "admin@contoso.example"]).secret, "token-from-sub-guest");
});

test("ado token: an account that is not signed in gets no token, and no other account's is written in its place", () => {
  const { status, stderr, secret, az } = run([{ id: "sub-a", user: "you@contoso.example", current: true }], ["--account", "admin@contoso.example"]);
  assert.equal(status, 1);
  assert.equal(secret, "");
  assert.deepEqual(tokenCalls(az), []);
  assert.match(stderr, /The Azure CLI has no sign-in for admin@contoso\.example, so no token is written/);
  assert.match(stderr, /Signed in here: you@contoso\.example\. No other account's token is used in its place\./);
  assert.match(stderr, /AZURE_CONFIG_DIR/);
});

test("ado token: with nobody signed in it says how to sign in, and as whom when an account is named", () => {
  const plain = run([]);
  assert.equal(plain.status, 1);
  assert.equal(plain.secret, "");
  assert.match(plain.stderr, /The Azure CLI has no valid sign-in, so the factory cannot reach Azure DevOps/);
  const named = run([], ["--account", "admin@contoso.example"]);
  assert.equal(named.status, 1);
  assert.match(named.stderr, /no sign-in for admin@contoso\.example/);
  assert.match(named.stderr, /Signed in here: nobody\./);
});

test("ado token: an option it does not know, or an account with a space in it, is refused before anything is asked", () => {
  const unknown = run([], ["--acount", "x"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /usage: .*ado-token\.sh \[--once\] \[--account <sign-in name>\]/);
  const spaced = run([], ["--account", "you and me"]);
  assert.equal(spaced.status, 2);
  assert.match(spaced.stderr, /the account is a sign-in name/);
});
