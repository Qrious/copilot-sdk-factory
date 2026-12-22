import { randomBytes } from "node:crypto";
import pg from "pg";
import { HttpError, findRepo, type FactoryConfig, type McpAuth, type McpOAuth, type McpServer, type McpServerView, type RepoScope, type Skill } from "@cf/shared";
import { McpOAuthFlow, SIGN_IN_MS } from "./mcpOAuth.ts";

/**
 * Skills and MCP servers, managed on the board. Each applies to every
 * repository or to a chosen few, and can be switched off without deleting it.
 *
 * MCP headers can hold secrets (an API key). They are stored here, on the
 * control side, given to the broker (which adds them to the requests it
 * forwards), and never returned to the board or put in a session pod.
 *
 * A server with OAuth sign-in keeps its tokens here too. The broker gets an
 * Authorization header made from the current access token, renewed here when
 * it is about to run out; the refresh token and client secret never leave.
 */

export interface CatalogStore {
  init(): Promise<void>;
  listSkills(): Promise<Skill[]>;
  putSkill(skill: Skill): Promise<void>;
  deleteSkill(id: string): Promise<boolean>;
  listServers(): Promise<McpServer[]>;
  putServer(server: McpServer): Promise<void>;
  deleteServer(id: string): Promise<boolean>;
  /**
   * Takes the sign-in that is waiting under this state: in one step, the
   * server that has it is returned as it was and stored without it. So of
   * two callbacks with the same state, only one gets it.
   */
  claimSignIn(state: string): Promise<McpServer | undefined>;
  /**
   * Changes one server in one step: `change` gets the record as it is stored
   * now and returns the new one, or undefined to leave it. For what is
   * written after waiting on another server (a token exchange, a renewal),
   * so it cannot put back a record that was edited, switched off or deleted
   * in the meantime. Returns what was stored, or undefined.
   */
  updateServer(id: string, change: (current: McpServer) => McpServer | undefined): Promise<McpServer | undefined>;
}

export class MemoryCatalogStore implements CatalogStore {
  private skills = new Map<string, Skill>();
  private servers = new Map<string, McpServer>();
  async init(): Promise<void> {}
  async listSkills(): Promise<Skill[]> {
    return [...this.skills.values()].map((s) => structuredClone(s)).sort((a, b) => a.name.localeCompare(b.name));
  }
  async putSkill(skill: Skill): Promise<void> {
    this.skills.set(skill.id, structuredClone(skill));
  }
  async deleteSkill(id: string): Promise<boolean> {
    return this.skills.delete(id);
  }
  async listServers(): Promise<McpServer[]> {
    return [...this.servers.values()].map((s) => structuredClone(s)).sort((a, b) => a.name.localeCompare(b.name));
  }
  async putServer(server: McpServer): Promise<void> {
    this.servers.set(server.id, structuredClone(server));
  }
  async deleteServer(id: string): Promise<boolean> {
    return this.servers.delete(id);
  }
  async claimSignIn(state: string): Promise<McpServer | undefined> {
    // No await between finding and clearing: nothing else runs in between.
    const server = [...this.servers.values()].find((s) => s.oauth?.pending?.state === state);
    if (!server?.oauth) return undefined;
    const { pending: _p, ...settled } = server.oauth;
    this.servers.set(server.id, { ...server, oauth: settled });
    return structuredClone(server);
  }
  async updateServer(id: string, change: (current: McpServer) => McpServer | undefined): Promise<McpServer | undefined> {
    const current = this.servers.get(id);
    const next = current && change(structuredClone(current));
    if (!next) return undefined;
    this.servers.set(id, structuredClone(next));
    return next;
  }
}

/** Its own small tables next to the goals; one JSON document per item. */
export class PgCatalogStore implements CatalogStore {
  private pool: pg.Pool;
  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 2 });
  }
  async init(): Promise<void> {
    await this.pool.query(`
      create table if not exists catalog_skills (id text primary key, data jsonb not null);
      create table if not exists catalog_mcp_servers (id text primary key, data jsonb not null);
    `);
  }
  private async list<T extends { name: string }>(table: string): Promise<T[]> {
    const result = await this.pool.query<{ data: T }>(`select data from ${table}`);
    return result.rows.map((row) => row.data).sort((a, b) => a.name.localeCompare(b.name));
  }
  private async put(table: string, id: string, data: unknown): Promise<void> {
    await this.pool.query(`insert into ${table} (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data`, [id, data]);
  }
  private async remove(table: string, id: string): Promise<boolean> {
    return ((await this.pool.query(`delete from ${table} where id = $1`, [id])).rowCount ?? 0) > 0;
  }
  listSkills = () => this.list<Skill>("catalog_skills");
  putSkill = (skill: Skill) => this.put("catalog_skills", skill.id, skill);
  deleteSkill = (id: string) => this.remove("catalog_skills", id);
  listServers = () => this.list<McpServer>("catalog_mcp_servers");
  putServer = (server: McpServer) => this.put("catalog_mcp_servers", server.id, server);
  deleteServer = (id: string) => this.remove("catalog_mcp_servers", id);
  async claimSignIn(state: string): Promise<McpServer | undefined> {
    // One statement: the row is locked, read and written without its pending
    // sign-in. A second callback waits for the lock, then finds no row with this state.
    const result = await this.pool.query<{ data: McpServer }>(
      `with waiting as (select id, data from catalog_mcp_servers where data #>> '{oauth,pending,state}' = $1 for update)
       update catalog_mcp_servers s set data = s.data #- '{oauth,pending}' from waiting where s.id = waiting.id returning waiting.data as data`,
      [state],
    );
    return result.rows[0]?.data;
  }
  async updateServer(id: string, change: (current: McpServer) => McpServer | undefined): Promise<McpServer | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const current = (await client.query<{ data: McpServer }>("select data from catalog_mcp_servers where id = $1 for update", [id])).rows[0]?.data;
      const next = current && change(current);
      if (next) await client.query("update catalog_mcp_servers set data = $2 where id = $1", [id, next]);
      await client.query("commit");
      return next;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Headers the broker sets itself; a stored value would break the request or the fence. */
const RESERVED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "cookie"]);

type Body = Record<string, unknown>;
const asBody = (input: unknown): Body => (typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Body) : {});
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const newId = () => `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

export function inScope(scope: RepoScope, repoId: string): boolean {
  return scope === "all" || scope.includes(repoId);
}

/** How a server is told who is calling. Records from before OAuth have no `auth`. */
export function authOf(server: Pick<McpServer, "transport" | "auth" | "headers">): McpAuth {
  if (server.transport !== "http") return "none";
  return server.auth ?? (Object.keys(server.headers ?? {}).length > 0 ? "headers" : "none");
}

/** What the board sees of a server: no header values, no tokens, no client secret. */
export function view(server: McpServer): McpServerView {
  const { headers, oauth, auth: _auth, ...rest } = server;
  const auth = authOf(server);
  return {
    ...rest, auth, headerNames: Object.keys(headers ?? {}).sort(),
    ...(auth === "oauth" && oauth ? {
      oauth: {
        issuer: new URL(oauth.issuer).host,
        status: oauth.accessToken ? "signed_in" as const : "needed" as const,
        ...(oauth.signedInAt && oauth.accessToken ? { signedInAt: oauth.signedInAt } : {}),
        ...(oauth.problem ? { problem: oauth.problem } : {}),
        ...(oauth.scopes ? { scopes: oauth.scopes } : {}),
        ...(oauth.clientId && !oauth.registered ? { clientId: oauth.clientId } : {}),
        hasClientSecret: Boolean(oauth.clientSecret) && !oauth.registered,
      },
    } : {}),
  };
}

/** Whether two OAuth setups are for the same server and the same client. */
const sameSetup = (a: McpOAuth, b: McpOAuth) => a.resource === b.resource && a.tokenEndpoint === b.tokenEndpoint && a.clientId === b.clientId;

/** A stored OAuth setup with the tokens (or the lack of them) that an exchange or a renewal came to, and nothing else of its result. */
function withTokens(current: McpOAuth, result: McpOAuth): McpOAuth {
  const { accessToken: _a, refreshToken: _r, expiresAt: _e, problem: _q, signedInAt: _s, ...kept } = current;
  return {
    ...kept,
    ...(result.accessToken ? { accessToken: result.accessToken } : {}),
    ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
    ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
    ...(result.problem ? { problem: result.problem } : {}),
    ...(result.signedInAt ? { signedInAt: result.signedInAt } : {}),
  };
}

export class Catalog {
  private config: FactoryConfig;
  private store: CatalogStore;
  private oauth: McpOAuthFlow;
  /** One token renewal per server at a time: a refresh token is often good for one use. */
  private renewing = new Map<string, Promise<McpServer | undefined>>();

  constructor(config: FactoryConfig, store: CatalogStore, oauth = new McpOAuthFlow()) {
    this.config = config;
    this.store = store;
    this.oauth = oauth;
  }

  private scope(value: unknown): RepoScope {
    if (value === undefined || value === "all") return "all";
    if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, "Choose all repositories or at least one");
    const ids = [...new Set(value.map(String))];
    for (const id of ids) if (!findRepo(this.config, id)) throw new HttpError(400, `No repository "${id}" in factory.yaml`);
    return ids;
  }

  private stringList(value: unknown, what: string, pattern?: RegExp): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new HttpError(400, `${what} must be a list of text`);
    const list = (value as string[]).map((v) => v.trim()).filter(Boolean);
    if (pattern) for (const v of list) if (!pattern.test(v)) throw new HttpError(400, `${what}: "${v.slice(0, 60)}" is not allowed`);
    return list;
  }

  // Skills

  listSkills(): Promise<Skill[]> {
    return this.store.listSkills();
  }

  async saveSkill(input: unknown, id?: string): Promise<Skill> {
    const body = asBody(input);
    const all = await this.store.listSkills();
    const existing = id ? all.find((s) => s.id === id) : undefined;
    if (id && !existing) throw new HttpError(404, "No such skill");
    const name = text(body.name ?? existing?.name);
    if (!NAME.test(name)) throw new HttpError(400, "Name the skill with lowercase letters, digits and dashes (up to 40)");
    if (all.some((s) => s.name === name && s.id !== id)) throw new HttpError(409, `There is already a skill called "${name}"`);
    const description = text(body.description ?? existing?.description);
    if (description.length < 10 || description.length > 1024) throw new HttpError(400, "Describe when to use the skill in 10 to 1,024 characters; the agent decides from this");
    // Frontmatter is the factory's to write; a pasted one is dropped.
    const markdown = text(body.body ?? existing?.body).replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
    if (markdown.length < 10 || markdown.length > 32_000) throw new HttpError(400, "Write the skill's instructions in 10 to 32,000 characters");
    const now = new Date().toISOString();
    const skill: Skill = {
      id: existing?.id ?? newId(), name, description, body: markdown,
      enabled: body.enabled === undefined ? (existing?.enabled ?? true) : body.enabled === true,
      repos: body.repos === undefined && existing ? existing.repos : this.scope(body.repos),
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    await this.store.putSkill(skill);
    return skill;
  }

  async deleteSkill(id: string): Promise<void> {
    if (!(await this.store.deleteSkill(id))) throw new HttpError(404, "No such skill");
  }

  // MCP servers

  async listServers(): Promise<McpServerView[]> {
    return (await this.store.listServers()).map(view);
  }

  /**
   * Header values in the input: a text replaces the stored value, null keeps
   * it (the board never has it to send back), and a name left out is removed.
   */
  async saveServer(input: unknown, id?: string): Promise<McpServerView> {
    const body = asBody(input);
    const all = await this.store.listServers();
    const existing = id ? all.find((s) => s.id === id) : undefined;
    if (id && !existing) throw new HttpError(404, "No such MCP server");
    const name = text(body.name ?? existing?.name);
    if (!NAME.test(name)) throw new HttpError(400, "Name the server with lowercase letters, digits and dashes (up to 40)");
    if (all.some((s) => s.name === name && s.id !== id)) throw new HttpError(409, `There is already an MCP server called "${name}"`);
    const transport = (body.transport ?? existing?.transport) as McpServer["transport"];
    if (transport !== "http" && transport !== "stdio") throw new HttpError(400, "Transport must be http or stdio");
    const now = new Date().toISOString();
    const base = {
      id: existing?.id ?? newId(), name, transport,
      tools: this.stringList(body.tools === undefined ? existing?.tools : body.tools, "Tools", /^[A-Za-z0-9_.-]{1,64}$/),
      enabled: body.enabled === undefined ? (existing?.enabled ?? true) : body.enabled === true,
      repos: body.repos === undefined && existing ? existing.repos : this.scope(body.repos),
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    let server: McpServer;
    if (transport === "http") {
      const url = text(body.url ?? existing?.url);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new HttpError(400, "Give the server's address, such as https://mcp.example.com/mcp");
      }
      if (parsed.protocol !== "https:") throw new HttpError(400, "A remote MCP server must use https");
      if (parsed.username || parsed.password) throw new HttpError(400, "Put credentials in a header, not in the address");
      const was = existing ? authOf(existing) : undefined;
      const auth = (body.auth ?? was ?? (body.headers && Object.keys(body.headers).length > 0 ? "headers" : "none")) as McpAuth;
      if (auth !== "none" && auth !== "headers" && auth !== "oauth") throw new HttpError(400, "Sign-in must be none, headers or oauth");
      // Headers belong to the headers kind only; switching away drops the stored ones.
      const given = auth !== "headers" ? {} : body.headers === undefined ? Object.fromEntries(Object.keys(existing?.headers ?? {}).map((k) => [k, null])) : body.headers;
      if (typeof given !== "object" || given === null || Array.isArray(given)) throw new HttpError(400, "Headers must be name and value pairs");
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(given)) {
        if (!HEADER.test(key) || RESERVED_HEADERS.has(key.toLowerCase())) throw new HttpError(400, `The header "${key.slice(0, 40)}" is not allowed`);
        if (value === null) {
          const kept = Object.entries(existing?.headers ?? {}).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
          if (kept === undefined) throw new HttpError(400, `Give a value for the header "${key}"`);
          headers[key] = kept;
        } else if (typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\r\n]/.test(value)) {
          headers[key] = value;
        } else {
          throw new HttpError(400, `The header "${key}" needs a value of one line, up to 4,096 characters`);
        }
      }
      if (auth === "headers" && Object.keys(headers).length === 0) throw new HttpError(400, "Add the header that carries the key, or choose no sign-in");
      server = { ...base, url: parsed.toString(), auth, headers };
      if (auth === "oauth") server.oauth = await this.oauthSetup(body.oauth, parsed.toString(), existing);
    } else {
      const command = text(body.command ?? existing?.command);
      if (!command || command.length > 200 || /\s/.test(command)) throw new HttpError(400, "Give the command without arguments, such as npx; put the arguments in the list");
      const args = this.stringList(body.args === undefined ? existing?.args : body.args, "Arguments");
      const envInput = body.env === undefined ? existing?.env ?? {} : body.env;
      if (typeof envInput !== "object" || envInput === null || Array.isArray(envInput)) throw new HttpError(400, "Environment must be name and value pairs");
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(envInput)) {
        if (!ENV.test(key)) throw new HttpError(400, `The environment variable "${key.slice(0, 40)}" is not allowed`);
        if (typeof value !== "string" || value.length > 4096) throw new HttpError(400, `The environment variable "${key}" needs a text value`);
        env[key] = value;
      }
      server = { ...base, command, args, env };
    }
    await this.store.putServer(server);
    return view(server);
  }

  /**
   * The OAuth setup for a server being saved. The server's metadata is read
   * again when the address changed or OAuth was just chosen; otherwise the
   * setup and its tokens are kept. A client ID from the form replaces one the
   * factory registered, and ends the sign-in made with the old one.
   */
  private async oauthSetup(input: unknown, url: string, existing: McpServer | undefined): Promise<McpOAuth> {
    const form = asBody(input);
    const kept = existing?.oauth && existing.oauth.resource === url && authOf(existing) === "oauth" ? existing.oauth : undefined;
    let oauth: McpOAuth = kept ?? (await this.oauth.discover(url));
    if (form.scopes !== undefined) {
      const scopes = this.stringList(form.scopes, "Scopes", /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/);
      const { scopes: _s, ...rest } = oauth;
      oauth = { ...rest, ...(scopes.length > 0 ? { scopes } : {}) };
    }
    if (form.clientId !== undefined) {
      const clientId = text(form.clientId);
      if (clientId.length > 400 || /\s/.test(clientId)) throw new HttpError(400, "The client ID is one word of up to 400 characters");
      const manual = oauth.registered ? undefined : oauth.clientId;
      if (clientId !== (manual ?? "")) {
        const { clientId: _c, clientSecret: _k, registered: _r, redirectUri: _u, accessToken: _a, refreshToken: _f, expiresAt: _e, signedInAt: _i, pending: _p, ...rest } = oauth;
        oauth = { ...rest, ...(clientId ? { clientId } : {}) };
      }
    }
    // A text replaces the stored secret; null or nothing keeps it (the board never has it to send back).
    if (typeof form.clientSecret === "string" && form.clientSecret.length > 0) {
      if (form.clientSecret.length > 4096 || /[\r\n]/.test(form.clientSecret)) throw new HttpError(400, "The client secret is one line of up to 4,096 characters");
      if (!oauth.clientId || oauth.registered) throw new HttpError(400, "Give the client ID that the secret belongs to");
      oauth = { ...oauth, clientSecret: form.clientSecret };
    }
    return oauth;
  }

  /** Whether an address offers OAuth sign-in, for the form to say so before saving. */
  async probe(input: unknown): Promise<{ oauth: boolean; issuer?: string; reason?: string }> {
    const url = text(asBody(input).url);
    try {
      if (new URL(url).protocol !== "https:") throw new HttpError(400, "A remote MCP server must use https");
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(400, "Give the server's address, such as https://mcp.example.com/mcp");
    }
    try {
      return { oauth: true, issuer: new URL((await this.oauth.discover(url)).issuer).host };
    } catch (error) {
      if (error instanceof HttpError) return { oauth: false, reason: error.message };
      throw error;
    }
  }

  private async oauthServer(id: string): Promise<McpServer & { oauth: McpOAuth }> {
    const server = (await this.store.listServers()).find((s) => s.id === id);
    if (!server) throw new HttpError(404, "No such MCP server");
    if (authOf(server) !== "oauth" || !server.oauth) throw new HttpError(409, `The MCP server ${server.name} does not use OAuth sign-in`);
    return server as McpServer & { oauth: McpOAuth };
  }

  /** Starts a sign-in: where to send the person's browser. `origin` is the board's own address. */
  async startSignIn(id: string, origin: string): Promise<string> {
    const server = await this.oauthServer(id);
    const { url, oauth } = await this.oauth.start(server.oauth, `${origin}/oauth/callback`);
    await this.store.putServer({ ...server, oauth });
    return url;
  }

  /**
   * The browser came back from the sign-in server. The state says which
   * sign-in this is; it works once, and for ten minutes. It is used up by
   * the first callback that names it, whatever comes of that callback.
   */
  async finishSignIn(params: URLSearchParams): Promise<McpServerView> {
    const state = params.get("state") ?? "";
    // The state is taken before anything else happens, so it cannot be used twice, not even by two callbacks at once.
    const server = state ? await this.store.claimSignIn(state) : undefined;
    if (!server?.oauth?.pending || server.oauth.pending.state !== state) throw new HttpError(400, "This sign-in is not one the factory started, or it was already used. Start again from the board.");
    if (this.oauth.now() - Date.parse(server.oauth.pending.startedAt) > SIGN_IN_MS) throw new HttpError(400, "The sign-in took longer than ten minutes. Start again from the board.");
    const code = params.get("code");
    if (params.get("error") || !code) throw new HttpError(400, params.get("error") === "access_denied" ? "The sign-in was cancelled." : "The sign-in server reported a problem. Start again from the board.");
    const claimed = server.oauth;
    const oauth = await this.oauth.finish(claimed, code);
    // The exchange took a while. The tokens go onto the record as it is now, and only when it is still the
    // setup this sign-in was started for: not onto one that was edited, signed in to again or deleted meanwhile.
    const saved = await this.store.updateServer(server.id, (current) =>
      authOf(current) === "oauth" && current.oauth && !current.oauth.pending && sameSetup(current.oauth, claimed)
        ? { ...current, oauth: withTokens(current.oauth, oauth), updatedAt: new Date().toISOString() }
        : undefined);
    if (!saved) throw new HttpError(409, "The MCP server was changed while you were signing in, so this sign-in was not kept. Start again from the board.");
    return view(saved);
  }

  /** Forgets the tokens. The client registration stays, so signing in again is one step. */
  async signOut(id: string): Promise<McpServerView> {
    const server = await this.oauthServer(id);
    const { accessToken: _a, refreshToken: _r, expiresAt: _e, signedInAt: _s, pending: _p, problem: _q, ...oauth } = server.oauth;
    const saved = { ...server, oauth };
    await this.store.putServer(saved);
    return view(saved);
  }

  /**
   * The server with a token that is good for a while yet, renewed and stored
   * when it was about to run out. Undefined when the server was changed or
   * removed while the renewal ran: it is then left out of this answer.
   */
  private fresh(server: McpServer & { oauth: McpOAuth }): Promise<McpServer | undefined> {
    if (!server.oauth.accessToken || !this.oauth.due(server.oauth)) return Promise.resolve(server);
    const running = this.renewing.get(server.id);
    if (running) return running;
    const renewal = (async () => {
      try {
        let renewed: McpOAuth;
        try {
          renewed = await this.oauth.refresh(server.oauth);
        } catch {
          // The sign-in server could not be reached: the old token is used while it lasts.
          return server;
        }
        // Only the tokens are written, onto the record as it is now, and only when it is still the same sign-in.
        return await this.store.updateServer(server.id, (current) =>
          authOf(current) === "oauth" && current.oauth && sameSetup(current.oauth, server.oauth) && current.oauth.refreshToken === server.oauth.refreshToken
            ? { ...current, oauth: withTokens(current.oauth, renewed) }
            : undefined);
      } finally {
        this.renewing.delete(server.id);
      }
    })();
    this.renewing.set(server.id, renewal);
    return renewal;
  }

  async deleteServer(id: string): Promise<void> {
    if (!(await this.store.deleteServer(id))) throw new HttpError(404, "No such MCP server");
  }

  /**
   * For the broker: what is switched on for a repository, with the MCP
   * headers. Internal only. A server with OAuth sign-in comes with an
   * Authorization header made from its current token and without its OAuth
   * setup; one nobody is signed in to is left out, so sessions start without it.
   */
  async forRepo(repoId: string): Promise<{ skills: Skill[]; mcpServers: McpServer[] }> {
    const [skills, servers] = await Promise.all([this.store.listSkills(), this.store.listServers()]);
    const mcpServers: McpServer[] = [];
    for (const server of servers.filter((s) => s.enabled && inScope(s.repos, repoId))) {
      const { oauth: setup, ...plain } = server;
      if (authOf(server) !== "oauth") {
        mcpServers.push(plain);
        continue;
      }
      if (!setup) continue;
      const now = await this.fresh({ ...server, oauth: setup });
      // A renewal takes a while: what the record says after it decides, not what it said before.
      if (!now || !now.enabled || !inScope(now.repos, repoId) || authOf(now) !== "oauth") continue;
      const { oauth, ...current } = now;
      if (oauth && this.oauth.usable(oauth)) mcpServers.push({ ...current, headers: { Authorization: `Bearer ${oauth.accessToken}` } });
    }
    return { skills: skills.filter((s) => s.enabled && inScope(s.repos, repoId)), mcpServers };
  }
}
