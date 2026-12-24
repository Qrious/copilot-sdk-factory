import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { McpAuth, McpServerView, RepoScope, Skill } from "@cf/shared/types";
import { deleteMcpServer, deleteSkill, getMcpServers, getSkills, probeMcpServer, saveMcpServer, saveSkill, signOutMcpServer, startMcpSignIn } from "./api.ts";

/**
 * The Settings view's Skills and MCP servers: what sessions get besides the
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
    <button
      type="button"
      className={shown ? "switch-button on" : "switch-button"}
      role="switch"
      aria-checked={shown}
      aria-label={label}
      title={shown ? "On: sessions get this" : "Off: sessions do not get this"}
      onClick={() => {
        const next = !shown;
        setShown(next);
        onChange(next).catch(() => setShown(!next));
      }}
    >
      <i aria-hidden="true" />
    </button>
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

/**
 * Sends the person to the server's sign-in page in a new tab. The tab is
 * opened at once (a browser blocks one opened later, after the factory has
 * answered) and cut loose from the board before it goes anywhere.
 */
function signIn(id: string): Promise<void> {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  return startMcpSignIn(id).then(
    (url) => {
      if (!url.startsWith("https://")) throw new Error("The factory gave a sign-in address that is not https");
      if (tab) tab.location.href = url;
      else window.location.href = url;
    },
    (e: Error) => {
      tab?.close();
      throw e;
    },
  );
}

const AUTH_CHOICES: Array<{ id: McpAuth; title: string }> = [
  { id: "none", title: "No sign-in" },
  { id: "headers", title: "API key header" },
  { id: "oauth", title: "OAuth sign-in" },
];

type Probe = { state: "idle" | "checking" } | { state: "found"; issuer: string } | { state: "missing"; reason: string };

function ServerForm({ server, repos, onDone }: { server?: McpServerView; repos: Repo[]; onDone: (saved: boolean) => void }) {
  const [name, setName] = useState(server?.name ?? "");
  const [transport, setTransport] = useState<"http" | "stdio">(server?.transport ?? "http");
  const [url, setUrl] = useState(server?.url ?? "");
  const [auth, setAuth] = useState<McpAuth>(server?.auth ?? "none");
  const [headers, setHeaders] = useState<HeaderRow[]>((server?.headerNames ?? []).map((n) => ({ name: n, value: "", kept: true })));
  const [clientId, setClientId] = useState(server?.oauth?.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [scopes, setScopes] = useState((server?.oauth?.scopes ?? []).join(" "));
  const [scopesTouched, setScopesTouched] = useState(false);
  const [probe, setProbe] = useState<Probe>({ state: "idle" });
  const [command, setCommand] = useState(server?.command ?? "");
  const [args, setArgs] = useState((server?.args ?? []).join("\n"));
  const [env, setEnv] = useState(Object.entries(server?.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"));
  const [tools, setTools] = useState((server?.tools ?? []).join(", "));
  const [scope, setScope] = useState<RepoScope>(server?.repos ?? "all");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const signedIn = server?.oauth?.status === "signed_in" && server.url === url;

  // Says whether the address offers OAuth before anything is saved.
  useEffect(() => {
    if (transport !== "http" || auth !== "oauth" || !/^https:\/\/[^\s/]+\.[^\s]+/.test(url)) return setProbe({ state: "idle" });
    setProbe({ state: "checking" });
    let current = true;
    const timer = setTimeout(() => {
      probeMcpServer(url).then(
        (found) => current && setProbe(found.oauth ? { state: "found", issuer: found.issuer ?? "" } : { state: "missing", reason: found.reason ?? "This server does not offer OAuth sign-in." }),
        (e: Error) => current && setProbe({ state: "missing", reason: e.message }),
      );
    }, 600);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [transport, auth, url]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const toolList = tools.split(",").map((t) => t.trim()).filter(Boolean);
    const input: Record<string, unknown> = { name, transport, tools: toolList, repos: scope };
    if (transport === "http") {
      input.url = url;
      input.auth = auth;
      // An empty value on a header the factory already has keeps the stored one.
      if (auth === "headers") input.headers = Object.fromEntries(headers.filter((h) => h.name.trim()).map((h) => [h.name.trim(), h.kept && !h.value ? null : h.value]));
      if (auth === "oauth") {
        input.oauth = {
          clientId: clientId.trim(),
          ...(clientSecret ? { clientSecret } : {}),
          ...(scopesTouched ? { scopes: scopes.split(/[\s,]+/).filter(Boolean) } : {}),
        };
      }
    } else {
      input.command = command;
      input.args = args.split("\n").map((a) => a.trim()).filter(Boolean);
      input.env = Object.fromEntries(env.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
        const at = line.indexOf("=");
        return at < 0 ? [line, ""] : [line.slice(0, at).trim(), line.slice(at + 1)];
      }));
    }
    setBusy(true);
    const fail = (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    };
    saveMcpServer(input, server?.id).then((saved) => {
      // Saved first, so a sign-in that is cancelled still leaves the server on the list.
      if (saved.auth === "oauth" && saved.oauth?.status !== "signed_in") return signIn(saved.id).then(() => onDone(true), (e: Error) => {
        onDone(true);
        window.alert(`The server is saved, but the sign-in did not start: ${e.message}`);
      });
      onDone(true);
    }, fail);
  };

  return (
    <Modal title={server ? `Edit the MCP server ${server.name}` : "Add an MCP server"} onClose={() => onDone(false)}>
      <form onSubmit={submit}>
        <label>
          Name
          <input className="mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="issues" pattern={NAME_PATTERN} required />
          <span className="field-hint">Its tools show up as name-tool, for example issues-search.</span>
        </label>
        <fieldset className="choice">
          <legend>Where it runs</legend>
          <div className="segmented wide">
            <button type="button" className={transport === "http" ? "on" : ""} aria-pressed={transport === "http"} onClick={() => setTransport("http")}>A remote server</button>
            <button type="button" className={transport === "stdio" ? "on" : ""} aria-pressed={transport === "stdio"} onClick={() => setTransport("stdio")}>A command in the session</button>
          </div>
        </fieldset>
        {transport === "http" ? (
          <>
            <label>
              Address
              <input className="mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" required />
              <span className="field-hint">Streamable HTTP. Sessions reach it through the broker, so it needs no place on the egress allowlist.</span>
            </label>
            <fieldset className="choice">
              <legend>How it signs in</legend>
              <div className="segmented wide">
                {AUTH_CHOICES.map((choice) => (
                  <button type="button" key={choice.id} className={auth === choice.id ? "on" : ""} aria-pressed={auth === choice.id} onClick={() => setAuth(choice.id)}>{choice.title}</button>
                ))}
              </div>
            </fieldset>
            {auth === "headers" && (
              <div className="auth-box">
                <p className="note">
                  Header values (such as an API key) stay in the factory: the broker adds them on the way, and they are never shown again or given to a session.
                </p>
                <div className="headers">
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
              </div>
            )}
            {auth === "oauth" && (
              <div className="auth-box">
                <p className={`probe ${probe.state}`} role="status">
                  {probe.state === "idle" && "Give the address, and the factory checks whether the server offers OAuth."}
                  {probe.state === "checking" && "Asking the server how it signs in…"}
                  {probe.state === "found" && <>This server asks for OAuth. Its sign-in page is at <code>{probe.issuer}</code>.</>}
                  {probe.state === "missing" && probe.reason}
                </p>
                <ol className="steps">
                  <li><strong>You sign in, in your own browser.</strong> A new tab opens at the server. The factory never sees your password.</li>
                  <li><strong>The factory keeps the tokens.</strong> Stored on the control side and renewed before they run out.</li>
                  <li><strong>Sessions call the broker.</strong> A pod gets a path on the broker and its own session token, nothing else.</li>
                </ol>
                <details className="advanced">
                  <summary>Advanced: client ID and scopes</summary>
                  <p className="field-hint">
                    Leave these empty when the server lets the factory register itself. Otherwise register a client there with the redirect address{" "}
                    <code>{window.location.origin}/oauth/callback</code> and fill in what it gives you.
                  </p>
                  <label>
                    Client ID
                    <input className="mono" value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
                  </label>
                  <label>
                    Client secret
                    <input type="password" autoComplete="off" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder={server?.oauth?.hasClientSecret ? "Stored; type to replace" : "Only if the server gave one"} />
                  </label>
                  <label>
                    Scopes
                    <input className="mono" value={scopes} onChange={(e) => {
                      setScopes(e.target.value);
                      setScopesTouched(true);
                    }} placeholder="What the server asks for" />
                    <span className="field-hint">Separated by spaces. Empty asks for what the server says it needs.</span>
                  </label>
                </details>
              </div>
            )}
          </>
        ) : (
          <>
            {!server && (
              <p className="note">
                <button
                  type="button"
                  className="small"
                  onClick={() => {
                    if (!name) setName("browser");
                    setCommand("factory-browser");
                    setArgs("");
                    setEnv("");
                  }}
                >
                  Use the built-in browser
                </button>{" "}
                Playwright with the Chromium that is in the session image: the agent can open the product it started in the session, click through it and read
                the page. It downloads nothing and needs no secret.
              </p>
            )}
            <label>
              Command
              <input className="mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" required />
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
              egress allowlist. For a server that needs a key or a sign-in, use a remote server; the factory keeps those.
            </p>
          </>
        )}
        <label>
          Tools sessions may use
          <input value={tools} onChange={(e) => setTools(e.target.value)} placeholder="All tools" />
          <span className="field-hint">Comma-separated; empty means all. A session may call every tool it sees, also one that changes something: list the tools here to keep it to those.</span>
        </label>
        <ScopeField repos={repos} value={scope} onChange={setScope} />
        {problem && <p className="banner" role="alert">{problem}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={() => onDone(false)}>Cancel</button>
          <button className="primary" disabled={busy}>
            {busy ? "Saving" : transport === "http" && auth === "oauth" && !signedIn ? "Save and sign in" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** How a server is told who is calling, and whether that is in order. */
function serverState(server: McpServerView): { kind: string; text: string; tone: "ok" | "warn" | "muted" } {
  if (!server.enabled) return { kind: server.transport === "stdio" ? "command" : server.auth === "oauth" ? "OAuth" : server.auth === "headers" ? "API key" : "open", text: "Off", tone: "muted" };
  if (server.transport === "stdio") return { kind: "command", text: "Ready", tone: "ok" };
  if (server.auth === "oauth") return server.oauth?.status === "signed_in" ? { kind: "OAuth", text: "Signed in", tone: "ok" } : { kind: "OAuth", text: "Sign-in needed", tone: "warn" };
  return { kind: server.auth === "headers" ? "API key" : "open", text: "Ready", tone: "ok" };
}

export function McpSection({ repos }: { repos: Repo[] }) {
  const [servers, reload, problem, fail] = useList(getMcpServers);
  const [editing, setEditing] = useState<McpServerView | "new">();
  // Signing in happens in another tab; coming back to this one shows the result.
  useEffect(() => {
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload]);
  return (
    <section className="catalog" aria-label="MCP servers">
      <div className="catalog-head">
        <h3>MCP servers</h3>
        <button onClick={() => setEditing("new")}>Add an MCP server</button>
      </div>
      <p className="muted hint">
        Tools from outside the repository. You sign in here, once: the factory keeps keys and tokens and renews them, so a session never sees one. Commands run inside the session with no secrets.
      </p>
      {problem && <p className="banner" role="alert">{problem}</p>}
      {servers && servers.length === 0 && <p className="empty-state">No MCP servers yet.</p>}
      {servers && servers.length > 0 && (
        <ul className="catalog-list">
          {servers.map((server) => {
            const state = serverState(server);
            const needsSignIn = server.auth === "oauth" && server.oauth?.status !== "signed_in";
            return (
              <li key={server.id} className={[server.enabled ? "" : "off", needsSignIn && server.enabled ? "attention" : ""].join(" ").trim()}>
                <div className="catalog-main">
                  <span className="catalog-title">
                    <span className="catalog-name mono">{server.name}</span>
                    <span className="chip">{server.transport === "http" ? "remote" : "command"}</span>
                    {server.transport === "http" && <span className="chip strong">{state.kind}</span>}
                    <span className={`state ${state.tone}`}>{state.text}</span>
                  </span>
                  <span className="catalog-detail mono">{server.transport === "http" ? server.url : [server.command, ...(server.args ?? [])].join(" ")}</span>
                  <span className="muted catalog-meta">
                    {scopeLabel(server.repos)}
                    {server.tools && server.tools.length > 0 ? ` · tools: ${server.tools.join(", ")}` : " · all tools"}
                    {server.headerNames.length > 0 ? ` · headers kept in the factory: ${server.headerNames.join(", ")}` : ""}
                    {server.transport === "stdio" ? " · runs inside the session, with no secrets" : ""}
                    {server.auth === "oauth" && server.oauth ? ` · signs in at ${server.oauth.issuer}` : ""}
                    {needsSignIn ? ` · ${server.oauth?.problem ?? "Nobody is signed in yet."} Sessions start without this server.` : ""}
                  </span>
                </div>
                <div className="catalog-actions">
                  {needsSignIn ? (
                    <button className="primary" onClick={() => signIn(server.id).catch(fail)}>Sign in</button>
                  ) : (
                    <Toggle on={server.enabled} label={`MCP server ${server.name} on`} onChange={(on) => saveMcpServer({ enabled: on }, server.id).then(reload, (e: Error) => {
                      fail(e);
                      throw e;
                    })} />
                  )}
                  {server.auth === "oauth" && !needsSignIn && (
                    <button className="small" onClick={() => {
                      if (window.confirm(`Sign out of ${server.name}? Sessions started after this do not get it until you sign in again.`)) signOutMcpServer(server.id).then(reload, fail);
                    }}>Sign out</button>
                  )}
                  <button className="small" onClick={() => setEditing(server)}>Edit</button>
                  <button className="danger small" onClick={() => {
                    if (window.confirm(`Delete the MCP server ${server.name}? Its stored headers and sign-in are deleted too.`)) deleteMcpServer(server.id).then(reload, fail);
                  }}>Delete</button>
                </div>
              </li>
            );
          })}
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
