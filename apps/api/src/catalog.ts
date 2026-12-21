import { randomBytes } from "node:crypto";
import pg from "pg";
import { HttpError, findRepo, type FactoryConfig, type McpServer, type McpServerView, type RepoScope, type Skill } from "@cf/shared";

/**
 * Skills and MCP servers, managed on the board. Each applies to every
 * repository or to a chosen few, and can be switched off without deleting it.
 *
 * MCP headers can hold secrets (an API key). They are stored here, on the
 * control side, given to the broker (which adds them to the requests it
 * forwards), and never returned to the board or put in a session pod.
 */

export interface CatalogStore {
  init(): Promise<void>;
  listSkills(): Promise<Skill[]>;
  putSkill(skill: Skill): Promise<void>;
  deleteSkill(id: string): Promise<boolean>;
  listServers(): Promise<McpServer[]>;
  putServer(server: McpServer): Promise<void>;
  deleteServer(id: string): Promise<boolean>;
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

/** What the board sees of a server: no header values. */
export function view(server: McpServer): McpServerView {
  const { headers, ...rest } = server;
  return { ...rest, headerNames: Object.keys(headers ?? {}).sort() };
}

export class Catalog {
  private config: FactoryConfig;
  private store: CatalogStore;

  constructor(config: FactoryConfig, store: CatalogStore) {
    this.config = config;
    this.store = store;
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
      const given = body.headers === undefined ? Object.fromEntries(Object.keys(existing?.headers ?? {}).map((k) => [k, null])) : body.headers;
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
      server = { ...base, url: parsed.toString(), headers };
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

  async deleteServer(id: string): Promise<void> {
    if (!(await this.store.deleteServer(id))) throw new HttpError(404, "No such MCP server");
  }

  /** For the broker: what is switched on for a repository, with the MCP headers. Internal only. */
  async forRepo(repoId: string): Promise<{ skills: Skill[]; mcpServers: McpServer[] }> {
    const [skills, servers] = await Promise.all([this.store.listSkills(), this.store.listServers()]);
    return {
      skills: skills.filter((s) => s.enabled && inScope(s.repos, repoId)),
      mcpServers: servers.filter((s) => s.enabled && inScope(s.repos, repoId)),
    };
  }
}
