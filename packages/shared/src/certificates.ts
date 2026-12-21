import { existsSync, readdirSync, readFileSync } from "node:fs";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

/**
 * Extra certificate authorities: typically a company's TLS-inspecting proxy,
 * without which nothing outside can be reached (dotnet restore, Copilot,
 * Azure DevOps). They come from the git-ignored certificates/ folder, which
 * deploy.sh loads into a ConfigMap.
 */

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** Every PEM certificate in the folder's files, in file-name order. */
export function readCertificates(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.(crt|pem|cer)$/i.test(name))
    .sort()
    .flatMap((name) => readFileSync(`${dir}/${name}`, "utf8").match(PEM) ?? []);
}

/**
 * Makes this Node process trust the folder's certificates as well as its
 * usual ones, for every TLS connection it opens (fetch and https alike).
 * Returns how many were added.
 */
export function trustCertificates(dir: string): number {
  const extra = readCertificates(dir);
  if (extra.length > 0) setDefaultCACertificates([...getCACertificates("default"), ...extra]);
  return extra.length;
}
