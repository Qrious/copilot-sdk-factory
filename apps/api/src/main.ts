import { loadConfig, log, requireEnv, usesAzureDevOps } from "@cf/shared";
import { SimulatedLauncher, SimulatedPullRequests, seedHistory } from "./dev.ts";
import { Factory, type PullRequestWatcher } from "./factory.ts";
import { KubernetesLauncher, type Launcher } from "./launcher.ts";
import { BrokerPullRequests } from "./pullRequests.ts";
import { Catalog, MemoryCatalogStore, PgCatalogStore, type CatalogStore } from "./catalog.ts";
import { BrokerBranches, BrokerTickets, BrokerWorkItems, NoTickets, SimulatedBranches, SimulatedWorkItems, SimulatedTickets, TicketBoard } from "./tickets.ts";
import { internalServer, publicServer } from "./server.ts";
import { MemoryStore, PgStore, type Store } from "./store.ts";

const dev = process.env.FACTORY_DEV === "1";
const config = loadConfig();
// Dev mode writes nowhere, so drafting a work item can be tried on the board without switching it on.
if (dev && usesAzureDevOps(config) && !config.azureDevOps.tickets.create) config.azureDevOps.tickets.create = { project: config.azureDevOps.tickets.project ?? "Tickets", type: "Product Backlog Item", assign: true };

let store: Store;
let launcher: Launcher;
let simulated: SimulatedLauncher | undefined;
if (dev) {
  store = new MemoryStore();
  launcher = simulated = new SimulatedLauncher();
} else {
  store = new PgStore(requireEnv("DATABASE_URL"));
  launcher = new KubernetesLauncher({
    namespace: process.env.SESSIONS_NAMESPACE ?? "cf-sessions",
    image: requireEnv("RUNNER_IMAGE"),
    runtimeClass: process.env.SESSION_RUNTIME_CLASS ?? "sysbox-runc",
    egressIp: requireEnv("EGRESS_IP"),
    brokerIp: requireEnv("BROKER_IP"),
    brokerHost: process.env.BROKER_HOST ?? "broker.cf.internal",
    timeoutMinutes: config.sessions.timeoutMinutes,
    memory: process.env.SESSION_MEMORY ?? "4Gi",
    cpu: process.env.SESSION_CPU ?? "2",
    agent: process.env.SESSION_AGENT || undefined,
  });
}
await store.init();
// Dev mode only: a made-up past, so the Metrics view has something to show (DEV_HISTORY=0 for an empty board).
if (dev && process.env.DEV_HISTORY !== "0") await seedHistory(store);

const signingKey = dev ? "dev-signing-key" : requireEnv("SESSION_SIGNING_KEY");
const internalKey = dev ? "dev-internal-key" : requireEnv("INTERNAL_KEY");
const pullRequests: PullRequestWatcher = dev ? new SimulatedPullRequests() : new BrokerPullRequests(requireEnv("BROKER_INTERNAL_URL"), internalKey);
const tickets = new TicketBoard(dev ? (usesAzureDevOps(config) ? new SimulatedTickets() : new NoTickets()) : new BrokerTickets(requireEnv("BROKER_INTERNAL_URL"), internalKey));
const factory = new Factory(config, store, launcher, signingKey, {
  pullRequests,
  prCheckMs: process.env.PR_CHECK_SECONDS ? Number(process.env.PR_CHECK_SECONDS) * 1000 : undefined,
  // In dev mode there is no Azure DevOps to write on: a stand-in takes the writes.
  workItems: dev ? new SimulatedWorkItems() : new BrokerWorkItems(requireEnv("BROKER_INTERNAL_URL"), internalKey),
  branches: dev ? new SimulatedBranches() : new BrokerBranches(requireEnv("BROKER_INTERNAL_URL"), internalKey),
});
if (simulated) simulated.factory = factory;

const allowedHosts = (process.env.ALLOWED_HOSTS ?? "localhost,127.0.0.1").split(",").map((host) => host.trim().toLowerCase());
const port = Number(process.env.PORT ?? 8080);
const internalPort = Number(process.env.INTERNAL_PORT ?? 8081);
// Skills and MCP servers, managed on the board.
const catalogStore: CatalogStore = dev ? new MemoryCatalogStore() : new PgCatalogStore(requireEnv("DATABASE_URL"));
await catalogStore.init();
const catalog = new Catalog(config, catalogStore);
// The board has no login. On a person's own machine it listens on loopback only; in the cluster the pod's port is reached through a port-forward bound to loopback (bootstrap/open.sh).
const bind = process.env.BIND ?? (dev ? "127.0.0.1" : undefined);
publicServer({ config, store, factory, tickets, catalog, webDir: process.env.WEB_DIR, allowedHosts }).listen(port, bind, () => log("web app and API listening", { port, dev }));
internalServer(factory, store, internalKey, catalog).listen(internalPort, dev ? "127.0.0.1" : undefined, () => log("internal API listening", { port: internalPort }));

setInterval(() => void factory.tick().catch((error) => log("tick failed", { error: String(error) })), 5000);
void factory.tick();

// Tickets change in Azure DevOps, not here; the board also has a refresh button.
const ticketMinutes = Number(process.env.TICKET_REFRESH_MINUTES ?? 5);
// After each fetch, tickets that carry the intake tag become goals by themselves (tickets.intake).
const fetchTickets = () => tickets.refresh().then((list) => (list.error ? [] : factory.intake(list.tickets, (id) => tickets.detail(id)))).catch((error) => log("ticket intake failed", { error: String(error) }));
void fetchTickets();
setInterval(() => void fetchTickets(), ticketMinutes * 60_000);
