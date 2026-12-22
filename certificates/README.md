# Extra certificate authorities

There are two kinds, kept apart: authorities for **TLS**, in this folder, and
authorities for **NuGet package signatures**, in `certificates/nuget-signing/`
([below](#package-signing-certificates)).

Certificates here are trusted by the session pods and the broker, on top of
the usual public ones. The usual reason is a company network that inspects
TLS: its proxy presents certificates signed by the company's own authority,
and without it `dotnet restore`, Copilot, npm and the broker's Azure DevOps
calls all fail with certificate errors.

The folder is **git-ignored** (only this README is shared), so a company
certificate never reaches the repository.

- Put the authority's certificate here as `.crt`, `.cer` or `.pem`, PEM or DER (Windows exports DER as `.cer`; it is converted). Only the certificate, never a private key.
- Run `bootstrap/deploy.sh`. It checks each file, prints whose certificate it is, and loads them into the cluster (a ConfigMap `cf-extra-ca` in `cf-control` and `cf-sessions`). Sessions started after that trust them.

What trusts them:

| Where | How |
|---|---|
| Session tools | The runner writes a bundle (system authorities plus these) and points `SSL_CERT_FILE` (.NET, OpenSSL), `NODE_EXTRA_CA_CERTS` (Node, npm, the Copilot runtime), `CURL_CA_BUNDLE` and `REQUESTS_CA_BUNDLE` at it. |
| A session's Docker engine | When the session starts as root (repositories with `run.docker: true`), they go into the system store first, so image pulls work through the proxy. |
| The broker | Added to Node's trusted authorities at start, for Azure DevOps, the feed proxy's upstream and MCP servers. |

To find the certificate on a Windows machine: in `certmgr.msc`, under
Trusted Root Certification Authorities, the company's root (often with the
proxy vendor's name), Export, "DER encoded binary".

Building the images (`bootstrap/build-images.sh`) behind the same proxy needs
the certificate in Docker's build environment as well; that is separate from
this folder.

## Package-signing certificates

Trusting an authority for TLS says nothing about packages it signed. If your
organization signs its NuGet packages with its own authority, .NET in a
session reports **NU3018** ("signing certificate is not trusted by the trust
provider", often with NU3042) although the feed itself works. It is a warning
by default, and an error with `signatureValidationMode` set to `require` or
with warnings treated as errors.

To trust that authority for package signatures, opt it in:

1. Make the folder `certificates/nuget-signing/` (git-ignored, like the rest) and put the **root** certificate of the signing authority in it, as `.crt`, `.cer` or `.pem`, PEM or DER, one certificate per file. An intermediate authority may be added next to its root. Not the signing certificate itself, and never a private key.
2. Check that it is the right one (below).
3. Run `bootstrap/deploy.sh`. It refuses anything that is not a certificate authority, prints the subject, SHA-256 fingerprint and end date of each, and loads them into the ConfigMap `cf-nuget-signing-ca` in `cf-sessions`. Sessions started after that trust them, and say so in the session log.

The first time, rebuild the images as well (`bootstrap/build-images.sh`), and
any image of your own built from the runner: the image has to have the link
NuGet reads. A session in an older image stops with a message that says this.
To opt out, empty the folder and run `bootstrap/deploy.sh` again.

The two kinds of trust are separate in both directions. A certificate in
`certificates/` is never trusted for signatures, and one in
`certificates/nuget-signing/` is never trusted for TLS, nor given to the
broker. An authority that does both goes in both folders.

### Check a certificate before you trust it

Everything that authority signs will be accepted, so compare the fingerprint
with one you got another way: from whoever runs the authority, or from a
Windows machine that has it (`certmgr.msc`, the certificate, Details). Do not
take it from the NU3042 message alone: that is what the package says about
itself.

```bash
openssl x509 -in certificates/nuget-signing/company-root.crt -noout -subject -issuer -enddate -fingerprint -sha256
```

(Add `-inform der` for a DER file with an older openssl.) To see which
authority signed a package, on any machine with the .NET SDK:

```bash
dotnet nuget verify --all -v normal Company.Package.1.0.0.nupkg
```

### How it works, and what it does not do

- On Linux, NuGet reads code-signing roots from one system file, `/etc/pki/ca-trust/extracted/pem/objsign-ca-bundle.pem`, and only when that is missing from the SDK's own `trustedroots/codesignctl.pem`. It uses one or the other, so the runner writes a bundle with the public roots of **every** installed SDK plus yours. With nothing opted in there is no such file, and .NET behaves as it always did.
- The runner does this as the unprivileged `node` user. The image links the system path to `/var/lib/factory-trust/`, which that user owns. No SDK file is changed and verification stays on.
- Timestamps are checked against each SDK's own `timestampctl.pem`, which nothing here changes. A private timestamp authority is still not trusted.
- NuGet says nothing about a bundle it cannot read; it goes back to the public roots. So the runner checks everything first, and a session with an unreadable certificate, or an SDK without its public roots, fails at the start with the reason. (A review is then held for a person. A readiness check is skipped, and the session that builds reports the problem.)
- With several SDKs, a public root that only one of them has is trusted by all of them. An SDK installed during a session does not add its roots.
- A `dotnet restore` inside a `docker build`, or in a container the product starts, does not see this trust.
- Revocation is not checked online (`NUGET_CERT_REVOCATION_MODE=offline` in the image). To stop trusting an authority, take it out of the folder.

**This is not a boundary against the agent.** The agent controls its own
session: it can edit the bundle, the repository's `nuget.config` or its
environment, and turn verification off for itself. Signature checks in a
session catch a wrong or tampered package during honest work. What has to hold
whatever the agent does belongs outside the pod: the feeds the broker allows,
and a pipeline that verifies signatures with its own trust.

`e2e/nuget-signing.sh` shows all of this with a throwaway authority: the same
signed package is refused before the opt-in and restored after it.
