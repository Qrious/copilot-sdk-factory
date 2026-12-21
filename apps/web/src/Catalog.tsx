import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { McpServerView, RepoScope, Skill } from "@cf/shared/types";
import { deleteMcpServer, deleteSkill, getMcpServers, getSkills, saveMcpServer, saveSkill } from "./api.ts";

/**
 * The Factory view's Skills and MCP servers: what sessions get besides the
 * repository's own instructions. Each applies to all repositories or a
 * chosen few, and can be switched off without deleting it.
 */

type Repo = { id: string };

/** Browsers compile `pattern` with the v flag, where a bare dash in a class is an error. */
const NAME_PATTERN = "[a-z0-9][a-z0-9\\-]{0,39}";

function scopeLabel(scope: RepoScope): string {
  return scope === "all" ? "All repositories" : scope.join(", ");
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog ref={dialog} onClose={onClose} className="dialog catalog-modal" aria-label={title}>
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

function ScopeField({ repos, value, onChange }: { repos: Repo[]; value: RepoScope; onChange: (scope: RepoScope) => void }) {
  const chosen = value === "all" ? [] : value;
  return (
    <fieldset className="scope">
      <legend>Repositories</legend>
      <label className="inline">
        <input type="radio" checked={value === "all"} onChange={() => onChange("all")} /> All repositories
      </label>
      <label className="inline">
        <input type="radio" checked={value !== "all"} onChange={() => onChange(repos[0] ? [repos[0].id] : [])} /> Only these:
      </label>
      {value !== "all" && (
        <div className="scope-repos">
          {repos.map((repo) => (
            <label key={repo.id} className="inline">
              <input
                type="checkbox"
                checked={chosen.includes(repo.id)}
                onChange={(e) => onChange(e.target.checked ? [...chosen, repo.id] : chosen.filter((id) => id !== repo.id))}
              />
              <code>{repo.id}</code>
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
}

/** Flips at once, and back if saving fails. */
function Toggle({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => Promise<unknown> }) {
  const [shown, setShown] = useState(on);
  useEffect(() => setShown(on), [on]);
  return (
    <label className="inline toggle" title={shown ? "Sessions get this" : "Switched off: sessions do not get this"}>
      <input
        type="checkbox"
        checked={shown}
        aria-label={label}
        onChange={(e) => {
          const next = e.target.checked;
          setShown(next);
          onChange(next).catch(() => setShown(!next));
        }}
      />
      {shown ? "On" : "Off"}
    </label>
  );
}

function useList<T>(load: () => Promise<T[]>): [T[] | undefined, () => void, string | undefined, (e: Error) => void] {
  const [list, setList] = useState<T[]>();
  const [problem, setProblem] = useState<string>();
  const reload = useCallback(() => {
    load().then((items) => {
      setList(items);
      setProblem(undefined);
    }, (e: Error) => setProblem(e.message));
  }, [load]);
  useEffect(reload, [reload]);
  return [list, reload, problem, (e: Error) => setProblem(e.message)];
}

// Skills

function SkillForm({ skill, repos, onDone }: { skill?: Skill; repos: Repo[]; onDone: (saved: boolean) => void }) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [body, setBody] = useState(skill?.body ?? "");
  const [scope, setScope] = useState<RepoScope>(skill?.repos ?? "all");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    saveSkill({ name, description, body, repos: scope }, skill?.id).then(() => onDone(true), (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    });
  };
  return (
    <Modal title={skill ? `Edit the skill ${skill.name}` : "Add a skill"} onClose={() => onDone(false)}>
      <form onSubmit={submit}>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="release-notes" pattern={NAME_PATTERN} required />
          <span className="field-hint">Lowercase letters, digits and dashes.</span>
        </label>
        <label>
          When to use it
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} required minLength={10} maxLength={1024}
            placeholder="Use when the task changes a public API: how we version and document it." />
          <span className="field-hint">The agent reads this to decide whether to load the skill.</span>
        </label>
        <label>
          Instructions (Markdown)
          <textarea className="mono" value={body} onChange={(e) => setBody(e.target.value)} rows={12} required minLength={10} maxLength={32000} />
          <span className="field-hint">The SKILL.md body. The factory writes the frontmatter itself.</span>
        </label>
        <ScopeField repos={repos} value={scope} onChange={setScope} />
        {problem && <p className="banner" role="alert">{problem}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={() => onDone(false)}>Cancel</button>
          <button className="primary" disabled={busy}>{busy ? "Saving" : "Save"}</button>
        </div>
      </form>
    </Modal>
  );
}

export function SkillsSection({ repos }: { repos: Repo[] }) {
  const [skills, reload, problem, fail] = useList(getSkills);
  const [editing, setEditing] = useState<Skill | "new">();
  return (
    <section className="catalog" aria-label="Skills">
      <div className="catalog-head">
        <h3>Skills</h3>
        <button onClick={() => setEditing("new")}>Add a skill</button>
      </div>
      <p className="muted hint">
        How-tos the agent loads when a task calls for one. Sessions get the skills that are on for their repository; the chat shows when one is used.
      </p>
      {problem && <p className="banner" role="alert">{problem}</p>}
      {skills && skills.length === 0 && <p className="muted">No skills yet.</p>}
      {skills && skills.length > 0 && (
        <ul className="catalog-list">
          {skills.map((skill) => (
            <li key={skill.id} className={skill.enabled ? "" : "off"}>
              <div className="catalog-main">
                <code className="catalog-name">{skill.name}</code>
                <span>{skill.description}</span>
                <span className="muted catalog-meta">{scopeLabel(skill.repos)}</span>
              </div>
              <div className="catalog-actions">
                <Toggle on={skill.enabled} label={`Skill ${skill.name} on`} onChange={(on) => saveSkill({ enabled: on }, skill.id).then(reload, (e: Error) => {
                  fail(e);
                  throw e;
                })} />
                <button className="small" onClick={() => setEditing(skill)}>Edit</button>
                <button className="danger small" onClick={() => {
                  if (window.confirm(`Delete the skill ${skill.name}? Sessions started after this no longer get it.`)) deleteSkill(skill.id).then(reload, fail);
                }}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <SkillForm skill={editing === "new" ? undefined : editing} repos={repos} onDone={(saved) => {
          setEditing(undefined);
          if (saved) reload();
        }} />
      )}
    </section>
  );
}

// MCP servers

type HeaderRow = { name: string; value: string; kept: boolean };

function ServerForm({ server, repos, onDone }: { server?: McpServerView; repos: Repo[]; onDone: (saved: boolean) => void }) {
  const [name, setName] = useState(server?.name ?? "");
  const [transport, setTransport] = useState<"http" | "stdio">(server?.transport ?? "http");
  const [url, setUrl] = useState(server?.url ?? "");
  const [headers, setHeaders] = useState<HeaderRow[]>((server?.headerNames ?? []).map((n) => ({ name: n, value: "", kept: true })));
  const [command, setCommand] = useState(server?.command ?? "");
  const [args, setArgs] = useState((server?.args ?? []).join("\n"));
  const [env, setEnv] = useState(Object.entries(server?.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"));
  const [tools, setTools] = useState((server?.tools ?? []).join(", "));
  const [scope, setScope] = useState<RepoScope>(server?.repos ?? "all");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const toolList = tools.split(",").map((t) => t.trim()).filter(Boolean);
    const input: Record<string, unknown> = { name, transport, tools: toolList, repos: scope };
    if (transport === "http") {
      input.url = url;
      // An empty value on a header the factory already has keeps the stored one.
      input.headers = Object.fromEntries(headers.filter((h) => h.name.trim()).map((h) => [h.name.trim(), h.kept && !h.value ? null : h.value]));
    } else {
      input.command = command;
      input.args = args.split("\n").map((a) => a.trim()).filter(Boolean);
      input.env = Object.fromEntries(env.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
        const at = line.indexOf("=");
        return at < 0 ? [line, ""] : [line.slice(0, at).trim(), line.slice(at + 1)];
      }));
    }
    setBusy(true);
    saveMcpServer(input, server?.id).then(() => onDone(true), (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    });
  };

  return (
    <Modal title={server ? `Edit the MCP server ${server.name}` : "Add an MCP server"} onClose={() => onDone(false)}>
      <form onSubmit={submit}>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="issues" pattern={NAME_PATTERN} required />
          <span className="field-hint">Its tools show up as name-tool, for example issues-search.</span>
        </label>
        <fieldset className="scope">
          <legend>Where it runs</legend>
          <label className="inline"><input type="radio" checked={transport === "http"} onChange={() => setTransport("http")} /> A remote server (streamable HTTP)</label>
          <label className="inline"><input type="radio" checked={transport === "stdio"} onChange={() => setTransport("stdio")} /> A command inside the session</label>
        </fieldset>
        {transport === "http" ? (
          <>
            <label>
              Address
              <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" required />
            </label>
            <p className="note">
              Sessions reach it through the broker, so it needs no place on the egress allowlist. Header values (such as an API key) stay in the factory:
              the broker adds them on the way, and they are never shown again or given to a session.
            </p>
            <div className="headers">
              <span className="field-label">Headers</span>
              {headers.map((h, i) => (
                <div key={i} className="header-row">
                  <input aria-label="Header name" value={h.name} placeholder="Authorization" onChange={(e) => setHeaders(headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                  <input aria-label="Header value" type="password" autoComplete="off" value={h.value} placeholder={h.kept ? "Stored; type to replace" : "Bearer ..."}
                    onChange={(e) => setHeaders(headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
                  <button type="button" className="small" onClick={() => setHeaders(headers.filter((_, j) => j !== i))} aria-label="Remove header">Remove</button>
                </div>
              ))}
              <button type="button" className="small" onClick={() => setHeaders([...headers, { name: "", value: "", kept: false }])}>Add a header</button>
            </div>
          </>
        ) : (
          <>
            <label>
              Command
              <input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" required />
            </label>
            <label>
              Arguments, one per line
              <textarea className="mono" value={args} onChange={(e) => setArgs(e.target.value)} rows={3} placeholder={"-y\n@example/mcp-server"} />
            </label>
            <label>
              Environment, NAME=value per line
              <textarea className="mono" value={env} onChange={(e) => setEnv(e.target.value)} rows={2} />
            </label>
            <p className="note warn">
              This runs inside the session pod: the agent can read its environment, so never put a secret here, and it can only reach the hosts on the
              egress allowlist. For a server that needs a key, use a remote server; the broker keeps its headers.
            </p>
          </>
        )}
        <label>
          Tools sessions may use
          <input value={tools} onChange={(e) => setTools(e.target.value)} placeholder="All tools" />
          <span className="field-hint">Comma-separated; empty means all. Tools that only read are allowed; others follow the goal's tier.</span>
        </label>
        <ScopeField repos={repos} value={scope} onChange={setScope} />
        {problem && <p className="banner" role="alert">{problem}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={() => onDone(false)}>Cancel</button>
          <button className="primary" disabled={busy}>{busy ? "Saving" : "Save"}</button>
        </div>
      </form>
    </Modal>
  );
}

export function McpSection({ repos }: { repos: Repo[] }) {
  const [servers, reload, problem, fail] = useList(getMcpServers);
  const [editing, setEditing] = useState<McpServerView | "new">();
  return (
    <section className="catalog" aria-label="MCP servers">
      <div className="catalog-head">
        <h3>MCP servers</h3>
        <button onClick={() => setEditing("new")}>Add an MCP server</button>
      </div>
      <p className="muted hint">
        Tools from outside the repository. Remote servers are reached through the broker, which keeps their keys; commands run inside the session with no secrets.
      </p>
      {problem && <p className="banner" role="alert">{problem}</p>}
      {servers && servers.length === 0 && <p className="muted">No MCP servers yet.</p>}
      {servers && servers.length > 0 && (
        <ul className="catalog-list">
          {servers.map((server) => (
            <li key={server.id} className={server.enabled ? "" : "off"}>
              <div className="catalog-main">
                <span>
                  <code className="catalog-name">{server.name}</code> <span className="tag muted">{server.transport === "http" ? "remote" : "command"}</span>
                </span>
                <code className="catalog-detail">{server.transport === "http" ? server.url : [server.command, ...(server.args ?? [])].join(" ")}</code>
                <span className="muted catalog-meta">
                  {scopeLabel(server.repos)}
                  {server.tools && server.tools.length > 0 ? ` · tools: ${server.tools.join(", ")}` : " · all tools"}
                  {server.headerNames.length > 0 ? ` · headers kept in the factory: ${server.headerNames.join(", ")}` : ""}
                </span>
              </div>
              <div className="catalog-actions">
                <Toggle on={server.enabled} label={`MCP server ${server.name} on`} onChange={(on) => saveMcpServer({ enabled: on }, server.id).then(reload, (e: Error) => {
                  fail(e);
                  throw e;
                })} />
                <button className="small" onClick={() => setEditing(server)}>Edit</button>
                <button className="danger small" onClick={() => {
                  if (window.confirm(`Delete the MCP server ${server.name}? Its stored headers are deleted too.`)) deleteMcpServer(server.id).then(reload, fail);
                }}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <ServerForm server={editing === "new" ? undefined : editing} repos={repos} onDone={(saved) => {
          setEditing(undefined);
          if (saved) reload();
        }} />
      )}
    </section>
  );
}
