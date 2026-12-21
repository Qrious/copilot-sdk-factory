import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { trustFactoryAuthority } from "../../../apps/runner/src/trust.ts";

test("trust: the factory's authority is added for the session's tools, and nothing happens without one", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-trust-"));
  const saved = { ssl: process.env.SSL_CERT_FILE, node: process.env.NODE_EXTRA_CA_CERTS };
  try {
    assert.equal(trustFactoryAuthority(join(dir, "missing.crt"), join(dir, "bundle.pem")), undefined);
    assert.equal(process.env.SSL_CERT_FILE, saved.ssl);

    const ca = join(dir, "ca.crt");
    writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    const bundle = trustFactoryAuthority(ca, join(dir, "bundle.pem"));
    assert.equal(bundle, join(dir, "bundle.pem"));
    assert.equal(process.env.SSL_CERT_FILE, bundle);
    assert.equal(process.env.NODE_EXTRA_CA_CERTS, ca);
    assert.match(readFileSync(bundle!, "utf8"), /MIIB\n-----END CERTIFICATE-----\n$/);
  } finally {
    for (const [name, value] of [["SSL_CERT_FILE", saved.ssl], ["NODE_EXTRA_CA_CERTS", saved.node]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
