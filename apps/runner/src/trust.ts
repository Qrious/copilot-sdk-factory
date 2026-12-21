import { existsSync, readFileSync, writeFileSync } from "node:fs";

const SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

/**
 * Adds the factory's certificate authority to what the session's tools trust,
 * so they accept the broker's feed proxy as the Azure Artifacts hosts. The
 * runner runs unprivileged and cannot change the system store, so it writes a
 * bundle (system authorities plus the factory's) and points the tools at it
 * through the environment, which the Copilot runtime and the commands it runs
 * inherit: SSL_CERT_FILE for .NET and other OpenSSL users, NODE_EXTRA_CA_CERTS
 * for Node and npm.
 *
 * Returns the bundle's path, or undefined when the factory has no authority
 * (no feeds configured).
 */
export function trustFactoryAuthority(caFile = process.env.FACTORY_TRUST_FILE, bundle = "/tmp/factory-ca-bundle.pem"): string | undefined {
  if (!caFile || !existsSync(caFile)) return undefined;
  const ca = readFileSync(caFile, "utf8").trim();
  if (!ca.includes("BEGIN CERTIFICATE")) return undefined;
  const system = existsSync(SYSTEM_BUNDLE) ? readFileSync(SYSTEM_BUNDLE, "utf8").trim() : "";
  writeFileSync(bundle, `${system}\n${ca}\n`, { mode: 0o644 });
  process.env.SSL_CERT_FILE = bundle;
  process.env.NODE_EXTRA_CA_CERTS = caFile;
  return bundle;
}
