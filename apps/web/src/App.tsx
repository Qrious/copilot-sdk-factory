import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Goal, GoalStatus, SessionEvent, Stage, Tier } from "@cf/shared/types";
import { createTask, getFactory, getGoal, getGoals, subscribe, type FactoryInfo } from "./api.ts";

const COLUMNS: Array<{ id: Stage | "closed"; title: string; hint: string }> = [
  { id: "plan", title: "Plan", hint: "Proposal" },
  { id: "design", title: "Design", hint: "Specs and design" },
  { id: "build", title: "Build", hint: "Tasks and code" },
  { id: "test", title: "Test", hint: "Verify" },
  { id: "review", title: "Review", hint: "Pull request" },
  { id: "closed", title: "Closed", hint: "Failed or no changes" },
];

const STATUS: Record<GoalStatus, string> = {
  queued: "Queued",
  running: "Session running",
  pr_open: "Pull request open",
  no_changes: "No changes",
  failed: "Failed",
};

const isClosed = (goal: Goal) => goal.status === "failed" || goal.status === "no_changes";
const column = (goal: Goal) => (isClosed(goal) ? "closed" : goal.stage);

function age(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

/** Links come from the factory's own services, but only web addresses are ever made clickable. */
const safeLink = (url: string | undefined) => (url && /^https:\/\//.test(url) ? url : undefined);

export function App() {
  const [info, setInfo] = useState<FactoryInfo>();
  const [goals, setGoals] = useState<Goal[]>([]);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const selectedRef = useRef<string | undefined>(undefined);
  selectedRef.current = selectedId;

  const reload = useCallback(() => {
    getGoals().then(setGoals, (e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    getFactory().then(setInfo, (e: Error) => setError(e.message));
    reload();
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    const stop = subscribe(
      (change) => {
        if (change.kind === "goal") {
          setGoals((list) => (list.some((g) => g.id === change.goal.id) ? list.map((g) => (g.id === change.goal.id ? change.goal : g)) : [...list, change.goal]));
        } else if (change.event.goalId === selectedRef.current) {
          setEvents((list) => (list.some((e) => e.seq === change.event.seq) ? list : [...list, change.event]));
        }
      },
      (up) => {
        setLive(up);
        // Anything that changed while the stream was down is picked up here.
        if (up) reload();
      },
    );
    return () => {
      clearInterval(clock);
      stop();
    };
  }, [reload]);

  useEffect(() => {
    setEvents([]);
    if (!selectedId) return;
    let current = true;
    getGoal(selectedId).then(
      ({ events: loaded }) => current && setEvents(loaded),
      (e: Error) => current && setError(e.message),
    );
    return () => {
      current = false;
    };
  }, [selectedId]);

  const selected = goals.find((goal) => goal.id === selectedId);
  const running = goals.filter((goal) => goal.status === "running").length;
  const byColumn = useMemo(() => {
    const map = new Map<string, Goal[]>();
    for (const goal of goals) map.set(column(goal), [...(map.get(column(goal)) ?? []), goal]);
    return map;
  }, [goals]);

  return (
    <div className="app">
      <header className="top">
        <div>
          <h1>Copilot Factory</h1>
          <p className="muted">{info ? info.organization.replace(/^https:\/\//, "") : "Connecting"}</p>
        </div>
        <div className="top-right">
          <span className="meter" title="Sessions running, out of the most that run at once">
            <strong>{running}</strong> of {info?.maxConcurrent ?? "?"} sessions
          </span>
          <span className={live ? "dot live" : "dot"} title={live ? "Live updates on" : "Reconnecting"} />
          <button className="primary" onClick={() => setCreating(true)} disabled={!info}>
            New ad hoc task
          </button>
        </div>
      </header>

      {error && (
        <p className="banner" role="alert">
          {error} <button onClick={() => setError(undefined)}>Dismiss</button>
        </p>
      )}

      <main className={selected ? "layout with-detail" : "layout"}>
        <section className="board" aria-label="Goals by stage">
          {COLUMNS.map((col) => {
            const list = byColumn.get(col.id) ?? [];
            return (
              <div className="column" key={col.id}>
                <h2>
                  {col.title} <span className="count">{list.length}</span>
                </h2>
                <p className="muted hint">{col.hint}</p>
                {list.map((goal) => (
                  <button key={goal.id} className={goal.id === selectedId ? "card selected" : "card"} onClick={() => setSelectedId(goal.id)}>
                    <span className="card-title">{goal.title}</span>
                    <span className="card-meta">
                      <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span>
                    </span>
                    <span className="card-meta muted">
                      {goal.repoId} · {goal.tier} · {age(goal.updatedAt, now)}
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
          {goals.length === 0 && <p className="empty muted">No goals yet. Start an ad hoc task to see a session run.</p>}
        </section>

        {selected && <Detail key={selected.id} goal={selected} events={events} onClose={() => setSelectedId(undefined)} />}
      </main>

      {creating && info && (
        <NewTask
          info={info}
          onClose={() => setCreating(false)}
          onCreated={(goal) => {
            setCreating(false);
            setSelectedId(goal.id);
            reload();
          }}
        />
      )}
    </div>
  );
}

function Detail({ goal, events, onClose }: { goal: Goal; events: SessionEvent[]; onClose: () => void }) {
  const pr = safeLink(goal.prUrl);
  const shown = events.filter((event) => event.text !== "");
  const end = useRef<HTMLLIElement>(null);
  const seen = useRef(0);
  useEffect(() => {
    // Follow new lines as they arrive, but open a goal at its top.
    // (No value may be returned here: scrollIntoView returns a promise in current browsers.)
    if (seen.current > 0 && shown.length > seen.current) end.current?.scrollIntoView({ block: "nearest" });
    seen.current = shown.length;
  }, [shown.length]);

  return (
    <aside className="detail" aria-label="Goal">
      <div className="detail-head">
        <h2>{goal.title}</h2>
        <button onClick={onClose} aria-label="Close">
          Close
        </button>
      </div>
      <p>
        <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span>
      </p>
      <dl>
        <dt>Repository</dt>
        <dd>{goal.repoId}</dd>
        <dt>Tier</dt>
        <dd>{goal.tier}</dd>
        <dt>Branch</dt>
        <dd>
          <code>{goal.branch}</code>
        </dd>
        {goal.prUrl && (
          <>
            <dt>Pull request</dt>
            <dd>{pr ? <a href={pr} target="_blank" rel="noreferrer">Open in Azure DevOps</a> : goal.prUrl}</dd>
          </>
        )}
      </dl>
      <h3>Task</h3>
      <p className="pre">{goal.description}</p>
      {goal.summary && (
        <>
          <h3>{goal.status === "failed" ? "What went wrong" : "Session summary"}</h3>
          <p className="pre">{goal.summary}</p>
        </>
      )}
      <h3>Session</h3>
      {shown.length === 0 ? (
        <p className="muted">Nothing yet.</p>
      ) : (
        <ol className="events">
          {shown.map((event) => (
            <li key={event.seq} className={event.type.replace(/\./g, "-")}>
              <time>{new Date(event.at).toLocaleTimeString()}</time>
              <span className="event-type">{event.type}</span>
              <span className="event-text">{event.text}</span>
            </li>
          ))}
          <li ref={end} aria-hidden="true" />
        </ol>
      )}
    </aside>
  );
}

function NewTask({ info, onClose, onCreated }: { info: FactoryInfo; onClose: () => void; onCreated: (goal: Goal) => void }) {
  const [repoId, setRepoId] = useState(info.repos[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tier, setTier] = useState<Tier>("exploration");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    createTask({ repoId, title, description, tier }).then(onCreated, (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    });
  };

  return (
    <dialog ref={dialog} onClose={onClose} className="dialog">
      <form onSubmit={submit}>
        <h2>New ad hoc task</h2>
        <p className="muted">Runs one session in the repository you pick. It pushes a branch and opens a draft pull request.</p>
        <label>
          Repository
          <select value={repoId} onChange={(e) => setRepoId(e.target.value)}>
            {info.repos.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.id} ({repo.project})
              </option>
            ))}
          </select>
        </label>
        <label>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} minLength={3} maxLength={120} required autoFocus />
        </label>
        <label>
          What should be done
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={7} minLength={10} required />
        </label>
        <label>
          Tier
          <select value={tier} onChange={(e) => setTier(e.target.value as Tier)}>
            <option value="exploration">Exploration: any command inside the workspace</option>
            <option value="routine">Routine: only git and the repository's declared commands</option>
            <option value="critical">Critical: same rules as routine for now</option>
          </select>
        </label>
        {problem && (
          <p className="banner" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Starting" : "Start task"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
