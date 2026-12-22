import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { trustPackageSigning, type SigningPaths } from "../../../apps/runner/src/signingTrust.ts";
import { sessionJob } from "../../../apps/api/src/launcher.ts";
import type { Goal } from "@cf/shared";

const pki = mkdtempSync(join(tmpdir(), "cf-signing-pki-"));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: pki, stdio: "pipe" });

/** A throwaway authority or signing certificate; `issuer` signs it, or it signs itself. */
function certificate(name: string, ca: boolean, issuer?: string): string {
  writeFileSync(join(pki, `${name}.ext`), `basicConstraints=critical,CA:${ca ? "TRUE" : "FALSE"}\n`);
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=Example ${name}`, "-keyout", `${name}.key`, "-out", `${name}.csr`);
  const signer = issuer ? ["-CA", `${issuer}.crt`, "-CAkey", `${issuer}.key`, "-CAcreateserial"] : ["-signkey", `${name}.key`];
  openssl("x509", "-req", "-in", `${name}.csr`, ...signer, "-days", "2", "-extfile", `${name}.ext`, "-out", `${name}.crt`);
  return readFileSync(join(pki, `${name}.crt`), "utf8").trim();
}
const root = certificate("root", true);
const intermediate = certificate("intermediate", true, "root");
const leaf = certificate("leaf", false, "root");
const publicA = certificate("public-a", true);
const publicB = certificate("public-b", true);
const shared = certificate("public-shared", true);

/** A session image: SDKs with their public roots, and the link NuGet reads, leading nowhere yet. */
function image(sdks: Record<string, string | undefined> = { "10.0.100": publicA }) {
  const dir = mkdtempSync(join(tmpdir(), "cf-signing-"));
  const paths = { certificates: join(dir, "opted-in"), dotnetRoot: join(dir, "dotnet"), bundle: join(dir, "bundle.pem"), systemBundle: join(dir, "system.pem") } satisfies SigningPaths;
  mkdirSync(paths.certificates);
  for (const [version, roots] of Object.entries(sdks)) {
    mkdirSync(join(paths.dotnetRoot, "sdk", version, "trustedroots"), { recursive: true });
    writeFileSync(join(paths.dotnetRoot, "sdk", version, "dotnet.dll"), "");
    writeFileSync(join(paths.dotnetRoot, "sdk", version, "trustedroots", "timestampctl.pem"), "timestamp roots");
    if (roots !== undefined) writeFileSync(join(paths.dotnetRoot, "sdk", version, "trustedroots", "codesignctl.pem"), roots);
  }
  symlinkSync(paths.bundle, paths.systemBundle);
  return { dir, paths, add: (name: string, text: string) => writeFileSync(join(paths.certificates, name), text) };
}
const pems = (file: string) => readFileSync(file, "utf8").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];

test("package signing: without an opted-in certificate nothing is written, whether or not the SDK is complete", () => {
  const { paths } = image({ "10.0.100": undefined });
  assert.equal(trustPackageSigning(paths), undefined);
  assert.equal(trustPackageSigning({ ...paths, certificates: join(paths.certificates, "missing") }), undefined);
  assert.equal(existsSync(paths.systemBundle), false, "NuGet keeps using the SDK's own roots");
});

test("package signing: an opted-in authority is added to the public roots, and the SDK's files stay as they are", () => {
  const { paths, add } = image({ "10.0.100": `${publicA}\n${publicB}\n` });
  add("company.crt", root);
  mkdirSync(join(paths.certificates, "..data")); // how Kubernetes mounts a ConfigMap
  assert.deepEqual(trustPackageSigning(paths), { added: ["CN=Example root"], sdks: ["10.0.100"] });
  assert.deepEqual(pems(paths.systemBundle), [publicA, publicB, root]);
  assert.equal(statSync(paths.bundle).mode & 0o777, 0o644);
  const trusted = join(paths.dotnetRoot, "sdk", "10.0.100", "trustedroots");
  assert.equal(readFileSync(join(trusted, "codesignctl.pem"), "utf8"), `${publicA}\n${publicB}\n`);
  assert.equal(readFileSync(join(trusted, "timestampctl.pem"), "utf8"), "timestamp roots");
  assert.doesNotMatch(readFileSync(paths.bundle, "utf8"), /timestamp/);
});

test("package signing: the public roots of every installed SDK are kept, each once", () => {
  const { paths, add } = image({ "8.0.400": `${publicA}\n${shared}\n`, "10.0.100": `${shared}\r\n${publicB}\r\n` });
  mkdirSync(join(paths.dotnetRoot, "sdk", "NuGetFallbackFolder")); // not an SDK
  add("company.crt", root);
  assert.deepEqual(trustPackageSigning(paths)?.sdks, ["10.0.100", "8.0.400"]);
  assert.deepEqual(pems(paths.systemBundle).sort(), [publicA, publicB, shared, root].sort());
});

test("package signing: an SDK without public roots is an error that names it, and nothing is written", () => {
  for (const roots of [undefined, ""]) {
    const { paths, add } = image({ "10.0.100": publicA, "6.0.100": roots });
    add("company.crt", root);
    assert.throws(() => trustPackageSigning(paths), /SDK 6\.0\.100 has no public signing roots/);
    assert.equal(existsSync(paths.bundle), false);
  }
});

test("package signing: an image without .NET has nothing to trust them", () => {
  const { paths, add } = image({});
  add("company.crt", root);
  assert.deepEqual(trustPackageSigning(paths), { added: ["CN=Example root"], sdks: [] });
  assert.equal(existsSync(paths.bundle), false);
});

test("package signing: a file that is not exactly certificate authorities is an error that names it", () => {
  const cases: Array<[string, RegExp]> = [
    ["not a certificate", /is not a PEM certificate/],
    ["", /is not a PEM certificate/],
    [`${root}\n-----BEGIN CERTIFICATE-----\ncut off`, /is not a PEM certificate/],
    ["-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----", /cannot be read/],
    [`${root}\n-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----`, /private key/],
    [leaf, /not a certificate authority/],
    [intermediate, /without its issuer/],
  ];
  for (const [text, message] of cases) {
    const { paths, add } = image();
    add("good.crt", publicB);
    add("wrong.crt", text);
    assert.throws(() => trustPackageSigning(paths), (error: Error) => message.test(error.message) && error.message.includes("wrong.crt"));
    assert.equal(existsSync(paths.bundle), false, "nothing is trusted after a mistake");
  }
  const { paths, add } = image();
  add("intermediate.crt", intermediate);
  add("root.crt", root);
  assert.equal(trustPackageSigning(paths)?.added.length, 2, "an intermediate with its root is fine");
});

test("package signing: an image where NuGet would not read the bundle is an error", () => {
  const { paths, add, dir } = image();
  add("company.crt", root);
  assert.throws(() => trustPackageSigning({ ...paths, systemBundle: join(dir, "no-link.pem") }), /Rebuild the runner image/);
  writeFileSync(join(dir, "other.pem"), publicA);
  assert.throws(() => trustPackageSigning({ ...paths, systemBundle: join(dir, "other.pem") }), /its own bundle/);
});

test("package signing: certificates for TLS and for signatures come from separate ConfigMaps", () => {
  const settings = { namespace: "s", image: "i", runtimeClass: "", egressIp: "", brokerIp: "", brokerHost: "b", timeoutMinutes: 1, memory: "1Gi", cpu: "1" };
  const pod = (sessionJob({ id: "g" } as Goal, "t", settings) as { spec: { template: { spec: { volumes: Array<{ name: string; configMap: { name: string } }>; containers: Array<{ volumeMounts: Array<{ name: string; mountPath: string }> }> } } } }).spec.template.spec;
  const mounted = (path: string) => pod.volumes.find((v) => v.name === pod.containers[0]!.volumeMounts.find((m) => m.mountPath === path)?.name)?.configMap.name;
  assert.equal(mounted("/etc/factory-extra-ca"), "cf-extra-ca");
  assert.equal(mounted("/etc/factory-nuget-signing-ca"), "cf-nuget-signing-ca");
});
