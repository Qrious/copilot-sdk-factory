import { X509Certificate } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export interface SigningPaths {
  /** The opted-in authorities: the cf-nuget-signing-ca ConfigMap, from certificates/nuget-signing/. */
  certificates?: string;
  dotnetRoot?: string;
  /** Where the runner writes the bundle; a folder the unprivileged runner owns. */
  bundle?: string;
  /** The one path NuGet looks at on Linux before an SDK's own code-signing roots. The image links it to `bundle`. */
  systemBundle?: string;
}

export interface SigningTrust {
  /** Subjects of the authorities added. */
  added: string[];
  /** SDK versions whose public roots are in the bundle. Empty: no SDK is installed, and nothing was written. */
  sdks: string[];
}

/**
 * Trusts the operator's own authorities for NuGet package signatures, on top
 * of the public ones. This is not TLS trust (trust.ts): only certificates put
 * in certificates/nuget-signing/ count, never those of a TLS-inspecting proxy.
 *
 * NuGet reads the system bundle instead of the SDK's trustedroots/codesignctl.pem,
 * not as well as it, so the bundle holds every installed SDK's public roots
 * too. A bundle NuGet cannot parse is skipped without a word, so everything is
 * checked here and a problem stops the session. Timestamp authorities have no
 * system bundle: each SDK keeps using its own timestampctl.pem.
 *
 * Returns undefined, and touches nothing, when no certificate is configured.
 */
export function trustPackageSigning(paths: SigningPaths = {}): SigningTrust | undefined {
  const certificates = paths.certificates ?? process.env.FACTORY_NUGET_SIGNING_CA_DIR ?? "/etc/factory-nuget-signing-ca";
  const dotnetRoot = paths.dotnetRoot ?? process.env.DOTNET_ROOT ?? "/usr/share/dotnet";
  const bundle = paths.bundle ?? "/var/lib/factory-trust/objsign-ca-bundle.pem";
  const systemBundle = paths.systemBundle ?? "/etc/pki/ca-trust/extracted/pem/objsign-ca-bundle.pem";

  const own = signingAuthorities(certificates);
  if (own.length === 0) return undefined;
  const added = own.map((cert) => cert.subject.replace(/\n/g, ", "));

  const sdks = installedSdks(dotnetRoot);
  if (sdks.length === 0) return { added, sdks };
  const roots = sdks.flatMap((sdk) => sdkRoots(`${dotnetRoot}/sdk/${sdk}/trustedroots/codesignctl.pem`, sdk));

  const contents = `${[...new Set([...roots, ...own.map((cert) => cert.toString().trim())])].join("\n")}\n`;
  // lstat: the image's link leads nowhere until the bundle is written.
  if (!lstatSync(systemBundle, { throwIfNoEntry: false })) {
    throw new Error(`Package signing: this session image has no link at ${systemBundle}, so .NET would not see the certificates from certificates/nuget-signing/. Rebuild the runner image from the current Dockerfile.runner (and your own image, if you build one from it).`);
  }
  // Written aside and moved, so that NuGet never reads half a bundle.
  writeFileSync(`${bundle}.new`, contents, { mode: 0o644 });
  renameSync(`${bundle}.new`, bundle);
  if (readFileSync(systemBundle, "utf8") !== contents) {
    throw new Error(`Package signing: this session image has its own bundle at ${systemBundle}, which .NET reads instead of the certificates from certificates/nuget-signing/. Remove it from the image, or empty that folder.`);
  }
  return { added, sdks };
}

/** The opted-in authorities. Every file must hold certificate authorities and nothing else; anything doubtful is an error. */
function signingAuthorities(dir: string): X509Certificate[] {
  if (!existsSync(dir)) return [];
  // Names with a dot in front are how Kubernetes mounts a ConfigMap (..data).
  const found = readdirSync(dir).filter((name) => !name.startsWith(".")).sort().flatMap((name) => {
    const problem = (what: string) => new Error(`Package signing: ${name} in certificates/nuget-signing/ ${what}. Correct it and run bootstrap/deploy.sh again.`);
    const text = readFileSync(`${dir}/${name}`, "utf8");
    if (text.includes("PRIVATE KEY")) throw problem("holds a private key; only the public certificate belongs there");
    const pems = text.match(PEM) ?? [];
    if (pems.length === 0 || text.replace(PEM, "").includes("-----BEGIN")) throw problem("is not a PEM certificate");
    return pems.map((pem) => {
      let cert: X509Certificate;
      try {
        cert = new X509Certificate(pem);
      } catch {
        throw problem("holds a certificate that cannot be read");
      }
      if (!cert.ca) throw problem("is not a certificate authority (CA:TRUE); use the authority that issued the signing certificate");
      return { cert, problem };
    });
  });
  // .NET takes only a self-signed certificate as a root; an intermediate alone would change nothing.
  for (const { cert, problem } of found) {
    if (!found.some((other) => cert.checkIssued(other.cert))) throw problem("is an intermediate authority without its issuer; add the root certificate as well");
  }
  return found.map(({ cert }) => cert);
}

function installedSdks(dotnetRoot: string): string[] {
  const dir = `${dotnetRoot}/sdk`;
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => existsSync(`${dir}/${name}/dotnet.dll`)).sort();
}

function sdkRoots(file: string, sdk: string): string[] {
  const roots = existsSync(file) ? (readFileSync(file, "utf8").match(PEM) ?? []) : [];
  if (roots.length > 0) return roots.map((pem) => pem.replace(/\r/g, ""));
  throw new Error(`Package signing: .NET SDK ${sdk} has no public signing roots (${file} is missing or empty). Without them, trusting the certificates from certificates/nuget-signing/ would make packages signed by public authorities fail. Install a complete SDK in the runner image (6.0.400 or newer has them), or empty that folder.`);
}
