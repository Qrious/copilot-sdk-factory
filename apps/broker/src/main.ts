import { existsSync, readFileSync } from "node:fs";
import { loadConfig, log, requireEnv, trustCertificates, usesAzureDevOps, usesGitHub } from "@cf/shared";
import { feedProxyServer } from "./feedProxy.ts";
import { brokerServer } from "./server.ts";
import { entraFromFile } from "./adoAuth.ts";

// A company's TLS-inspecting proxy, for example: the broker's calls to Azure DevOps go through it too.
const extra = trustCertificates(process.env.EXTRA_CA_DIR ?? "/etc/extra-ca");
if (extra > 0) log("trusting extra certificate authorities", { count: extra });
const config = loadConfig();
// A PAT, or with azureDevOps.auth: entra a short-lived Entra ID token that bootstrap/ado-token.sh keeps fresh.
const entra = config.azureDevOps.auth === "entra" ? entraFromFile(process.env.ADO_TOKEN_FILE ?? "/etc/ado-token/token") : undefined;
// A factory on GitHub alone has no Azure DevOps credential at all.
const adoPat = entra ?? (usesAzureDevOps(config) ? requireEnv("ADO_PAT") : "");
// The token for the repositories on GitHub. Asked for only when factory.yaml lists any.
const githubToken = usesGitHub(config) ? requireEnv("GITHUB_TOKEN") : undefined;
if (githubToken) log("GitHub: a token for the repositories there", { repos: config.github.repos.length, url: config.github.url });
if (entra) log("Azure DevOps sign-in: an Entra ID token", { ready: !entra().startsWith("Unavailable") });
const port = Number(process.env.PORT ?? 8080);
brokerServer({
  config,
  signingKey: requireEnv("SESSION_SIGNING_KEY"),
  internalKey: requireEnv("INTERNAL_KEY"),
  apiUrl: requireEnv("API_INTERNAL_URL").replace(/\/+$/, ""),
  adoPat,
  ...(githubToken ? { githubToken } : {}),
  copilotToken: requireEnv("COPILOT_GITHUB_TOKEN"),
  // Optional: only a factory with sonarqube.url in factory.yaml has one.
  ...(process.env.SONARQUBE_TOKEN ? { sonarToken: process.env.SONARQUBE_TOKEN } : {}),
  instructionsDir: process.env.INSTRUCTIONS_DIR ?? "/etc/factory-instructions",
  localReposDir: process.env.LOCAL_REPOS_DIR ?? "/var/lib/factory/local-repos",
}).listen(port, () => log("broker listening", { port }));

// The feed proxy needs the certificate deploy.sh makes; without it, sessions
// restore from public registries only.
const tlsDir = process.env.FEED_PROXY_TLS_DIR ?? "/etc/feed-proxy-tls";
const feedPort = Number(process.env.FEED_PROXY_PORT ?? 8443);
if (config.azureDevOps.feeds.length === 0) {
  log("feed proxy off: factory.yaml lists no feeds");
} else if (!existsSync(`${tlsDir}/tls.crt`)) {
  log("feed proxy off: no certificate", { tlsDir });
} else {
  feedProxyServer({ config, adoPat, cert: readFileSync(`${tlsDir}/tls.crt`), key: readFileSync(`${tlsDir}/tls.key`) })
    .listen(feedPort, () => log("feed proxy listening", { port: feedPort, feeds: config.azureDevOps.feeds.length }));
}
