import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../../bootstrap/signing-certs.sh");
const pki = mkdtempSync(join(tmpdir(), "cf-signing-certs-"));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: pki, stdio: "pipe" });
writeFileSync(join(pki, "ca.ext"), "basicConstraints=critical,CA:TRUE\n");
writeFileSync(join(pki, "leaf.ext"), "basicConstraints=critical,CA:FALSE\n");
openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=Example Root", "-keyout", "root.key", "-out", "root.csr");
openssl("x509", "-req", "-in", "root.csr", "-signkey", "root.key", "-days", "2", "-extfile", "ca.ext", "-out", "root.crt");
openssl("x509", "-in", "root.crt", "-outform", "der", "-out", "root.der");
for (const [name, ext] of [["intermediate", "ca.ext"], ["leaf", "leaf.ext"]] as const) {
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=Example ${name}`, "-keyout", `${name}.key`, "-out", `${name}.csr`);
  openssl("x509", "-req", "-in", `${name}.csr`, "-CA", "root.crt", "-CAkey", "root.key", "-CAcreateserial", "-days", "2", "-extfile", ext, "-out", `${name}.crt`);
}
const pem = (name: string) => readFileSync(join(pki, name), "utf8");

/** certificates/ with a TLS authority in it, and `files` in its nuget-signing folder. */
function run(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "cf-signing-run-"));
  const from = join(dir, "certificates", "nuget-signing");
  mkdirSync(from, { recursive: true });
  copyFileSync(join(pki, "root.crt"), join(dir, "certificates", "tls-proxy.crt"));
  for (const [name, source] of Object.entries(files)) {
    if (source.endsWith(".der")) copyFileSync(join(pki, source), join(from, name));
    else writeFileSync(join(from, name), source);
  }
  const result = spawnSync("bash", [script, from, join(dir, "out")], { encoding: "utf8" });
  return { ...result, out: readdirSync(join(dir, "out")), dir };
}

test("signing certificates: an empty or missing folder opts nothing in, whatever certificates/ holds for TLS", () => {
  const { status, stdout, out, dir } = run({});
  assert.equal(status, 0);
  assert.match(stdout, /Package-signing authorities: 0/);
  assert.deepEqual(out, []);
  assert.equal(spawnSync("bash", [script, join(dir, "missing"), join(dir, "out")]).status, 0);
});

test("signing certificates: PEM and DER authorities come out as PEM, with a fingerprint to compare", () => {
  const { status, stdout, stderr, out, dir } = run({ "a.cer": "root.der", "b.pem": pem("intermediate.crt"), "README.md": "notes" });
  assert.equal(status, 0, stderr);
  assert.deepEqual(out.sort(), ["a.crt", "b.crt"]);
  assert.match(readFileSync(join(dir, "out", "a.crt"), "utf8"), /^-----BEGIN CERTIFICATE-----/);
  assert.match(stdout, /Fingerprint=([0-9A-F]{2}:){31}[0-9A-F]{2}/i);
  assert.match(stdout, /Package-signing authorities: 2/);
});

test("signing certificates: a mistake stops the deployment and names the file", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ "x.crt": "nonsense" }, /x\.crt is not a certificate/],
    [{ "x.pem": pem("root.crt") + pem("root.key") }, /x\.pem holds a private key/],
    [{ "x.pem": pem("root.crt") + pem("intermediate.crt") }, /more than one certificate/],
    [{ "x.crt": pem("leaf.crt") }, /not a certificate authority/],
    [{ "x.crt": pem("intermediate.crt") }, /without its root/],
    [{ "x.der": "root.der" }, /not a \.crt, \.cer or \.pem/],
    [{ "x.crt": pem("root.crt"), "x.pem": pem("root.crt") }, /two files/],
  ];
  for (const [files, message] of cases) {
    const { status, stderr } = run(files);
    assert.equal(status, 1, String(message));
    assert.match(stderr, message);
  }
});
