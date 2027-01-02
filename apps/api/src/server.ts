import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { BRANCH_PLACEHOLDERS, HttpError, allRepos, hostOf, usesAzureDevOps, usesGitHub, openspecFor, planOn, bearer, computeMetrics, evalCases, learning, offeredModels, readJson, reviewOn, sameSecret, sendError, sendJson, type FactoryConfig, type NewSessionEvent, type VerifiedChange } from "@cf/shared";
import type { Factory } from "./factory.ts";
import type { Store } from "./store.ts";
import type { TicketBoard } from "./tickets.ts";
import type { Catalog } from "./catalog.ts";
import { catalogRoutes } from "./catalogRoutes.ts";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export interface PublicServerOptions {
  config: FactoryConfig;
  store: Store;
  factory: Factory;
  tickets: TicketBoard;
  webDir?: string;
  /** Host names the browser may use to reach the app, without port. */
  allowedHosts: string[];
  /** Skills and MCP servers managed on the board. */
  catalog?: Catalog;
}

/**
 * The app has no login: it is one person's machine. These two checks keep
 * other web pages in that person's browser from driving it. A page elsewhere
 * cannot send JSON here without a CORS preflight (which is never granted), and
 * a DNS-rebinding page arrives with its own host name.
 */
function guard(req: IncomingMessage, allowedHosts: string[]): void {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!allowedHosts.includes(host)) throw new HttpError(403, "Unknown host");
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "Send JSON");
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, "Cross-site request refused");
  }
}

export function publicServer(options: PublicServerOptions): Server {
  const { config, store, factory, tickets, webDir, allowedHosts, catalog } = options;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    guard(req, allowedHosts);
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (catalog && (await catalogRoutes(catalog, req, res, path))) return;

    if (path === "/api/instructions" && req.method === "GET") return sendJson(res, 200, { instructions: await store.listInstructions() });
    if (path === "/api/instructions" && req.method === "POST") return sendJson(res, 201, { instruction: await factory.saveInstruction(await readJson(req)) });
    const deleteMatch = /^\/api\/instructions\/([a-z0-9]+)\/delete$/.exec(path);
    if (deleteMatch && req.method === "POST") {
      if (!(await store.deleteInstruction(deleteMatch[1]!))) throw new HttpError(404, "No such instruction");
      return sendJson(res, 200, { ok: true });
    }

    if (path === "/api/metrics" && req.method === "GET") {
      const weeks = Math.min(52, Math.max(1, Number(url.searchParams.get("weeks") ?? 8) || 8));
      const now = new Date();
      // A goal's whole history counts (a goal can start before the period it ends in).
      const since = new Date(now.getTime() - (weeks + 26) * 7 * 86_400_000).toISOString();
      return sendJson(res, 200, computeMetrics(await store.listGoals(), await store.listEventsSince(since), now, weeks));
    }

    // What the factory can learn from what a person did after it; from the same goals and events as the metrics.
    if (path === "/api/learning" && req.method === "GET") {
      const settings = await store.getSettings();
      return sendJson(res, 200, learning(await store.listGoals(), await store.listEventsSince(new Date(0).toISOString()), await store.listInstructions(), settings.dismissedSuggestions ?? []));
    }
    if (path === "/api/learning/evals" && req.method === "GET") {
      return sendJson(res, 200, { cases: evalCases(await store.listGoals(), await store.listEventsSince(new Date(0).toISOString())) });
    }
    if (path === "/api/learning/dismiss" && req.method === "POST") {
      const body = (await readJson(req)) as { key?: unknown } | undefined;
      if (typeof body?.key !== "string" || body.key.length > 200) throw new HttpError(400, "Say which suggestion to put aside");
      const settings = await store.getSettings();
      await store.setSettings({ ...settings, dismissedSuggestions: [...new Set([...(settings.dismissedSuggestions ?? []), body.key])].slice(-500) });
      return sendJson(res, 200, { ok: true });
    }

    if (path === "/api/tickets" && req.method === "GET") return sendJson(res, 200, tickets.get());
    const startMatch = /^\/api\/tickets\/(\d{1,10})\/start$/.exec(path);
    if (startMatch && req.method === "POST") {
      const input = await readJson(req);
      const ticket = await tickets.detail(Number(startMatch[1]));
      const parent = ticket.parentId !== undefined ? await tickets.detail(ticket.parentId).catch(() => undefined) : undefined;
      return sendJson(res, 201, { goal: await factory.createTicketGoal(ticket, parent, input) });
    }
    const ticketMatch = /^\/api\/tickets\/(\d{1,10})$/.exec(path);
    if (ticketMatch && req.method === "GET") return sendJson(res, 200, { ticket: await tickets.detail(Number(ticketMatch[1])) });
    if (path === "/api/tickets/refresh" && req.method === "POST") {
      const list = await tickets.refresh();
      // Intake follows every fetch, also one a person asked for.
      if (!list.error) await factory.intake(list.tickets, (id) => tickets.detail(id)).catch(() => []);
      return sendJson(res, 200, list);
    }

    if (path === "/api/goals" && req.method === "GET") return sendJson(res, 200, { goals: await store.listGoals() });
    if (path === "/api/goals" && req.method === "POST") return sendJson(res, 201, { goal: await factory.createAdhocGoal(await readJson(req)) });

    const replyMatch = /^\/api\/goals\/([a-z0-9]+)\/reply$/.exec(path);
    if (replyMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.reply(replyMatch[1]!, await readJson(req)) });

    const budgetMatch = /^\/api\/goals\/([a-z0-9]+)\/budget$/.exec(path);
    if (budgetMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.decideBudget(budgetMatch[1]!, await readJson(req)) });
    // A request to draft a work item from, and the approval of its draft: the one step that creates the work item.
    if (path === "/api/drafts" && req.method === "POST") return sendJson(res, 201, { goal: await factory.createDraft(await readJson(req)) });
    const draftMatch = /^\/api\/goals\/([a-z0-9]+)\/draft\/approve$/.exec(path);
    if (draftMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.approveDraft(draftMatch[1]!, await readJson(req)) });
    // The goal's work item: a person asks on it, or has it read again after somebody answered there.
    const itemMatch = /^\/api\/goals\/([a-z0-9]+)\/work-item\/(ask|reread)$/.exec(path);
    if (itemMatch && req.method === "POST") {
      if (itemMatch[2] === "ask") return sendJson(res, 200, { goal: await factory.askOnWorkItem(itemMatch[1]!, await readJson(req)) });
      const goal = await store.getGoal(itemMatch[1]!);
      if (!goal) throw new HttpError(404, "No such goal");
      if (goal.workItemId === undefined) throw new HttpError(409, "This goal did not start from a work item");
      const ticket = await tickets.detail(goal.workItemId);
      const parent = ticket.parentId !== undefined ? await tickets.detail(ticket.parentId).catch(() => undefined) : undefined;
      return sendJson(res, 200, { goal: await factory.rereadWorkItem(goal.id, ticket, parent) });
    }
    const planMatch = /^\/api\/goals\/([a-z0-9]+)\/plan\/accept$/.exec(path);
    if (planMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.acceptPlan(planMatch[1]!, await readJson(req)) });
    const unmetMatch = /^\/api\/goals\/([a-z0-9]+)\/criteria\/accept$/.exec(path);
    if (unmetMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.acceptUnmet(unmetMatch[1]!) });
    const kindMatch = /^\/api\/goals\/([a-z0-9]+)\/plan\/kind$/.exec(path);
    if (kindMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.setPlanKind(kindMatch[1]!, await readJson(req)) });
    const feedbackMatch = /^\/api\/goals\/([a-z0-9]+)\/feedback$/.exec(path);
    if (feedbackMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.sendFeedback(feedbackMatch[1]!, await readJson(req)) });
    if (path === "/api/reviews" && req.method === "POST") return sendJson(res, 201, { goal: await factory.reviewPullRequest(await readJson(req)) });
    const publishMatch = /^\/api\/goals\/([a-z0-9]+)\/review\/publish$/.exec(path);
    if (publishMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.publishReview(publishMatch[1]!, await readJson(req)) });
    const reviewMatch = /^\/api\/goals\/([a-z0-9]+)\/review$/.exec(path);
    if (reviewMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.requestReview(reviewMatch[1]!) });
    const openChatMatch = /^\/api\/goals\/([a-z0-9]+)\/chat\/open$/.exec(path);
    if (openChatMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.openChat(openChatMatch[1]!, await readJson(req)) });
    const chatMatch = /^\/api\/goals\/([a-z0-9]+)\/chat$/.exec(path);
    if (chatMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.chatControl(chatMatch[1]!, await readJson(req)) });
    const autoFixMatch = /^\/api\/goals\/([a-z0-9]+)\/auto-fix$/.exec(path);
    if (autoFixMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.setAutoFix(autoFixMatch[1]!, await readJson(req)) });
    const stopMatch = /^\/api\/goals\/([a-z0-9]+)\/stop$/.exec(path);
    if (stopMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.stop(stopMatch[1]!) });

    // Taking something off Needs you, with a reason, and putting it back.
    const needMatch = /^\/api\/goals\/([a-z0-9]+)\/needs\/(dismiss|restore)$/.exec(path);
    if (needMatch && req.method === "POST") {
      return sendJson(res, 200, { goal: needMatch[2] === "dismiss" ? await factory.dismissNeed(needMatch[1]!, await readJson(req)) : await factory.restoreNeed(needMatch[1]!) });
    }

    const removeMatch = /^\/api\/goals\/([a-z0-9]+)\/remove$/.exec(path);
    if (removeMatch && req.method === "POST") return sendJson(res, 200, { goal: await factory.remove(removeMatch[1]!) });

    const goalMatch = /^\/api\/goals\/([a-z0-9]+)$/.exec(path);
    if (goalMatch && req.method === "GET") {
      const goal = await store.getGoal(goalMatch[1]!);
      if (!goal) throw new HttpError(404, "No such goal");
      return sendJson(res, 200, { goal, events: await store.listEvents(goal.id) });
    }

    if (path === "/api/factory" && req.method === "GET") {
      return sendJson(res, 200, {
        organization: config.azureDevOps.organization,
        // Without an azureDevOps section there are no work items: the board says so in place of the backlog.
        workItems: usesAzureDevOps(config),
        ...(usesGitHub(config) ? { github: { url: config.github.url } } : {}),
        repos: allRepos(config).map((repo) => ({
          id: repo.id, host: hostOf(repo), project: repo.project, repository: repo.repository,
          defaultBranch: repo.defaultBranch, ...(repo.baseBranch ? { baseBranch: repo.baseBranch } : {}), review: reviewOn(config, repo),
          // What a task in it starts with, so the board can say so before it is started.
          plan: planOn(config, repo), openspec: openspecFor(config, repo),
        })),
        plan: { workItems: config.plan.workItems },
        review: { maxRounds: config.review.maxRounds, significantLines: config.review.significantLines, significantFiles: config.review.significantFiles, ...(config.review.model ? { model: config.review.model } : {}), comment: config.review.comment, publish: config.review.publish },
        feeds: config.azureDevOps.feeds,
        models: { default: config.sessions.model, offered: offeredModels(config) },
        branchName: { ...(await factory.branchPattern()), placeholders: BRANCH_PLACEHOLDERS },
        tickets: { query: config.azureDevOps.tickets.query, timeZone: config.azureDevOps.tickets.timeZone, startTasks: config.azureDevOps.tickets.startTasks, taskTypes: config.azureDevOps.tickets.taskTypes, ...(config.azureDevOps.tickets.create ? { create: { project: config.azureDevOps.tickets.create.project, type: config.azureDevOps.tickets.create.type } } : {}), ask: config.azureDevOps.tickets.writeBack?.questions === true },
        status: await factory.status(),
      });
    }
    if (path === "/api/factory/branch-name" && req.method === "POST") return sendJson(res, 200, { branchName: { ...(await factory.setBranchPattern(await readJson(req))), placeholders: BRANCH_PLACEHOLDERS } });
    // The kill switch, and the way back.
    if (path === "/api/factory/pause" && req.method === "POST") return sendJson(res, 200, { status: await factory.pause(await readJson(req)) });
    if (path === "/api/factory/resume" && req.method === "POST") return sendJson(res, 200, { status: await factory.resume() });

    if (path === "/api/stream" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(": connected\n\n");
      const unsubscribe = factory.subscribe((change) => res.write(`data: ${JSON.stringify(change)}\n\n`));
      const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 25_000);
      req.on("close", () => {
        clearInterval(keepAlive);
        unsubscribe();
      });
      return;
    }

    if (path.startsWith("/api/")) throw new HttpError(404, "Not found");
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed");
    return serveStatic(res, webDir, path);
  }

  return createServer((req, res) => void handle(req, res).catch((error) => sendError(res, error)));
}

function serveStatic(res: ServerResponse, webDir: string | undefined, path: string): void {
  if (!webDir) throw new HttpError(404, "The web app is not built into this server; run it with npm run dev:web");
  const root = resolve(webDir);
  let file = resolve(join(root, normalize(decodeURIComponent(path))));
  if (file !== root && !file.startsWith(root + sep)) throw new HttpError(403, "Forbidden");
  // Anything that is not a file is a route inside the single-page app.
  if (!existsSync(file) || !statSync(file).isFile()) file = join(root, "index.html");
  if (!existsSync(file)) throw new HttpError(404, "Not found");
  const hashed = /[.-][A-Za-z0-9_-]{8,}\.(js|css|woff2)$/.test(file);
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

/** What the broker calls on behalf of session pods. Not reachable from the browser or from session pods. */
export function internalServer(factory: Factory, store: Store, internalKey: string, catalog?: Catalog): Server {
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The kubelet's readiness check: says nothing but that the process answers.
    if (req.url === "/healthz" && req.method === "GET") return sendJson(res, 200, { ok: true });
    if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
    const url = new URL(req.url ?? "/", "http://localhost");
    // Skills and MCP servers for a repository, MCP headers included: for the broker only.
    const forRepo = /^\/internal\/catalog\/([a-z0-9-]+)$/.exec(url.pathname);
    if (forRepo && req.method === "GET") return sendJson(res, 200, catalog ? await catalog.forRepo(forRepo[1]!) : { skills: [], mcpServers: [] });
    const saved = /^\/internal\/instructions\/([a-z0-9-]+)$/.exec(url.pathname);
    if (saved && req.method === "GET") return sendJson(res, 200, { instructions: await store.listInstructions(saved[1]!) });
    const match = /^\/internal\/goals\/([a-z0-9]+)(\/events|\/result|\/review|\/plan|\/question|\/chat)?$/.exec(url.pathname);
    if (!match) throw new HttpError(404, "Not found");
    const goalId = match[1]!;
    if (!match[2] && req.method === "GET") return sendJson(res, 200, await factory.goalForSession(goalId));
    if (match[2] === "/events" && req.method === "POST") {
      const body = (await readJson(req)) as { events?: unknown };
      if (!Array.isArray(body?.events)) throw new HttpError(400, "events must be a list");
      const events = body.events.slice(0, 200).map(cleanEvent);
      // The broker's own notes about a goal carry no session; a pod's events carry the number from its token.
      if ((body as { session?: unknown }).session === undefined) await factory.record(goalId, events);
      else await factory.recordFrom(goalId, Number((body as { session?: unknown }).session), events.map((event) => podEvent(event)));
      return sendJson(res, 200, { ok: true });
    }
    // The broker says which session a report is from (from its token) and, for a review, what it found out about the change itself.
    if (match[2] === "/result" && req.method === "POST") {
      const body = (await readJson(req)) as { session?: unknown } | undefined;
      return sendJson(res, 200, { goal: await factory.finish(goalId, body, Number(body?.session)) });
    }
    if (match[2] === "/question" && req.method === "POST") {
      const body = (await readJson(req)) as { session?: unknown } | undefined;
      await factory.ask(goalId, body, Number(body?.session));
      return sendJson(res, 200, { ok: true });
    }
    // An interactive session asks for the person's next message, or whether to stop the turn it is in.
    if (match[2] === "/chat" && req.method === "POST") {
      const body = (await readJson(req)) as { session?: unknown; waiting?: unknown } | undefined;
      return sendJson(res, 200, await factory.chatTake(goalId, Number(body?.session), body?.waiting === true));
    }
    if (match[2] === "/question" && req.method === "GET") return sendJson(res, 200, await factory.answerFor(goalId, Number(url.searchParams.get("session"))));
    if (match[2] === "/plan" && req.method === "POST") {
      const body = (await readJson(req)) as { session?: unknown } | undefined;
      return sendJson(res, 200, { goal: await factory.finishPlan(goalId, body, Number(body?.session)) });
    }
    if (match[2] === "/review" && req.method === "POST") {
      const body = (await readJson(req)) as { session?: unknown; verified?: unknown } | undefined;
      const seen = (typeof body?.verified === "object" && body.verified !== null ? body.verified : { problem: "the broker sent nothing" }) as Record<string, unknown>;
      // From the broker, which is trusted: only the shape is looked at.
      const verified: VerifiedChange = typeof seen.problem === "string" || typeof seen.head !== "string" || !Array.isArray(seen.files)
        ? { problem: typeof seen.problem === "string" ? seen.problem.slice(0, 300) : "the broker sent no commit" }
        : (seen as VerifiedChange);
      return sendJson(res, 200, await factory.finishReview(goalId, body, Number(body?.session), verified));
    }
    throw new HttpError(405, "Method not allowed");
  }
  return createServer((req, res) => void handle(req, res).catch((error) => sendError(res, error)));
}

/** What a session pod reports about itself: its runner, its probes, the model, its tools, the permission decisions, the SDK session. */
const POD_EVENTS = /^((runner|probe|assistant|tool|permission|session)\.[a-z0-9_.-]{1,60}|review\.(start|second|design_start))$/;
/** How far a pod's clock may be from this one before its time is not used. */
const CLOCK_SLACK_MS = 5 * 60_000;

/**
 * An event from a pod, kept to the kinds a pod has to tell. What a person
 * said, what the factory decided and how a review ended are written by the
 * control side only: a pod that sends one of those gets it filed as its own
 * remark, under a name that means nothing to the board or to the next session.
 */
export function podEvent(event: NewSessionEvent, now = Date.now()): NewSessionEvent {
  const known = POD_EVENTS.test(event.type);
  const at = Math.abs(Date.parse(event.at) - now) <= CLOCK_SLACK_MS ? event.at : new Date(now).toISOString();
  return known ? { ...event, at } : { at, type: "runner.other", text: `${event.type}: ${event.text}`.slice(0, 4000) };
}

/** Events come from inside a session pod, so nothing about them is trusted. */
function cleanEvent(input: unknown): NewSessionEvent {
  const event = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const at = typeof event.at === "string" && !Number.isNaN(Date.parse(event.at)) ? new Date(event.at).toISOString() : new Date().toISOString();
  const data = typeof event.data === "object" && event.data !== null && JSON.stringify(event.data).length <= 8000 ? (event.data as Record<string, unknown>) : undefined;
  return { at, type: String(event.type ?? "unknown").slice(0, 80), text: String(event.text ?? "").slice(0, 4000), data };
}
