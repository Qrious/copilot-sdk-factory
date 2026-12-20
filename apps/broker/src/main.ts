import { loadConfig, log, requireEnv } from "@cf/shared";
import { brokerServer } from "./server.ts";

const port = Number(process.env.PORT ?? 8080);
brokerServer({
  config: loadConfig(),
  signingKey: requireEnv("SESSION_SIGNING_KEY"),
  internalKey: requireEnv("INTERNAL_KEY"),
  apiUrl: requireEnv("API_INTERNAL_URL").replace(/\/+$/, ""),
  adoPat: requireEnv("ADO_PAT"),
  copilotToken: requireEnv("COPILOT_GITHUB_TOKEN"),
}).listen(port, () => log("broker listening", { port }));
