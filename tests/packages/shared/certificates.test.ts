import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { readCertificates, trustCertificates } from "../../../packages/shared/src/certificates.ts";

/** A throwaway authority and a localhost certificate it signed, like a company's inspecting proxy would present. */
function authority(dir: string): { ca: string; cert: string; key: string } {
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Test Inspecting Proxy CA", "-keyout", "ca.key", "-out", "ca.crt", "-addext", "basicConstraints=critical,CA:TRUE");
  run("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", "tls.key", "-out", "tls.csr");
  writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  run("x509", "-req", "-in", "tls.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-extfile", "ext.cnf", "-out", "tls.crt");
  return { ca: readFileSync(join(dir, "ca.crt"), "utf8"), cert: readFileSync(join(dir, "tls.crt"), "utf8"), key: readFileSync(join(dir, "tls.key"), "utf8") };
}

test("certificates: only PEM certificates from .crt, .cer and .pem files, in name order", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-certs-"));
  assert.deepEqual(readCertificates(join(dir, "missing")), []);
  const pem = (n: number) => `-----BEGIN CERTIFICATE-----\nMII${n}\n-----END CERTIFICATE-----`;
  writeFileSync(join(dir, "b.pem"), `${pem(2)}\n${pem(3)}\n`);
  writeFileSync(join(dir, "a.crt"), pem(1));
  writeFileSync(join(dir, "notes.txt"), pem(9));
  writeFileSync(join(dir, "key.pem"), "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n");
  assert.deepEqual(readCertificates(dir).map((c) => c.split("\n")[1]), ["MII1", "MII2", "MII3"]);
});

test("certificates: once trusted, fetch accepts a server signed by the extra authority", async () => {
  const work = mkdtempSync(join(tmpdir(), "cf-ca-"));
  const extra = mkdtempSync(join(tmpdir(), "cf-extra-"));
  const { ca, cert, key } = authority(work);
  writeFileSync(join(extra, "company.crt"), ca);
  const server = createServer({ cert, key }, (_req, res) => res.end("through the proxy"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://localhost:${(server.address() as AddressInfo).port}/`;
  const before = getCACertificates("default");
  try {
    await assert.rejects(fetch(url), "an unknown authority is refused");
    assert.equal(trustCertificates(extra), 1);
    assert.equal(await (await fetch(url)).text(), "through the proxy");
  } finally {
    setDefaultCACertificates(before);
    server.close();
  }
});
