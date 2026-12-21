import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readCertificates, trustCertificates } from "@cf/shared";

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
 * It adds the factory's own authority (for the feed proxy) and any extra
 * ones from the certificates/ folder, such as a company's TLS-inspecting
 * proxy. Returns the bundle's path, or undefined when there are neither.
 */
export function trustFactoryAuthority(
  caFile = process.env.FACTORY_TRUST_FILE,
  bundle = "/tmp/factory-ca-bundle.pem",
  extraDir = process.env.FACTORY_EXTRA_CA_DIR ?? "/etc/factory-extra-ca",
  nodeFile = "/tmp/factory-extra-ca.pem",
): string | undefined {
  const own = caFile && existsSync(caFile) ? readFileSync(caFile, "utf8").trim() : "";
  // A company's TLS-inspecting proxy, from the git-ignored certificates/ folder.
  const extra = readCertificates(extraDir);
  const added = [own.includes("BEGIN CERTIFICATE") ? own : "", ...extra].filter(Boolean);
  if (added.length === 0) return undefined;
  const system = existsSync(SYSTEM_BUNDLE) ? readFileSync(SYSTEM_BUNDLE, "utf8").trim() : "";
  writeFileSync(bundle, `${[system, ...added].filter(Boolean).join("\n")}\n`, { mode: 0o644 });
  writeFileSync(nodeFile, `${added.join("\n")}\n`, { mode: 0o644 });
  process.env.SSL_CERT_FILE = bundle; // .NET and other OpenSSL users
  process.env.NODE_EXTRA_CA_CERTS = nodeFile; // Node, npm, the Copilot runtime
  process.env.CURL_CA_BUNDLE = bundle;
  process.env.REQUESTS_CA_BUNDLE = bundle;
  if (extra.length > 0) trustCertificates(extraDir); // the runner's own connections
  return bundle;
}
