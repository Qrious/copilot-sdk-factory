import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { trustFactoryAuthority } from "../../../apps/runner/src/trust.ts";

test("trust: the factory's authority is added for the session's tools, and nothing happens without one", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-trust-"));
  const saved = { ssl: process.env.SSL_CERT_FILE, node: process.env.NODE_EXTRA_CA_CERTS, curl: process.env.CURL_CA_BUNDLE, requests: process.env.REQUESTS_CA_BUNDLE };
  try {
    const none = join(dir, "no-extra");
    assert.equal(trustFactoryAuthority(join(dir, "missing.crt"), join(dir, "bundle.pem"), none, join(dir, "node.pem")), undefined);
    assert.equal(process.env.SSL_CERT_FILE, saved.ssl);

    const ca = join(dir, "ca.crt");
    writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    const bundle = trustFactoryAuthority(ca, join(dir, "bundle.pem"), none, join(dir, "node.pem"));
    assert.equal(bundle, join(dir, "bundle.pem"));
    assert.equal(process.env.SSL_CERT_FILE, bundle);
    assert.equal(process.env.NODE_EXTRA_CA_CERTS, join(dir, "node.pem"));
    assert.match(readFileSync(join(dir, "node.pem"), "utf8"), /MIIB/);
    assert.match(readFileSync(bundle!, "utf8"), /MIIB\n-----END CERTIFICATE-----\n$/);
  } finally {
    for (const [name, value] of [["SSL_CERT_FILE", saved.ssl], ["NODE_EXTRA_CA_CERTS", saved.node], ["CURL_CA_BUNDLE", saved.curl], ["REQUESTS_CA_BUNDLE", saved.requests]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
