# Extra certificate authorities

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
