import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FINAL_STATUSES, type FactoryStatus, type Goal, type GoalStatus, type SessionEvent, type SavedInstruction, type Stage, type Ticket, type TicketList, type Tier } from "@cf/shared/types";
import { Chat } from "./Chat.tsx";
import { ticketGroups, type TicketGroup } from "./groups.ts";
import { TicketModal } from "./TicketModal.tsx";
import { createTask, getFactory, getGoal, getGoals, getTickets, pauseFactory, refreshTickets, replyToGoal, getInstructions, deleteInstruction, resumeFactory, stopGoal, subscribe, type FactoryInfo } from "./api.ts";

const COLUMNS: Array<{ id: Stage | "closed"; title: string; hint: string }> = [
  { id: "plan", title: "Plan", hint: "Your tickets, and proposals" },
  { id: "design", title: "Design", hint: "Specs and design" },
  { id: "build", title: "Build", hint: "Tasks and code" },
  { id: "test", title: "Test", hint: "Verify" },
  { id: "review", title: "Review", hint: "Pull request" },
  { id: "closed", title: "Closed", hint: "Merged, abandoned, stopped, failed or no changes" },
];

const STATUS: Record<GoalStatus, string> = {
  queued: "Queued",
  running: "Session running",
  pr_open: "Pull request open",
  merged: "Merged",
  abandoned: "Pull request abandoned",
  no_changes: "No changes",
  stopped: "Stopped",
  failed: "Failed",
};

const isClosed = (goal: Goal) => FINAL_STATUSES.includes(goal.status);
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
  const [status, setStatus] = useState<FactoryStatus>();
  const [ticketList, setTicketList] = useState<TicketList>({ tickets: [] });
  const [goals, setGoals] = useState<Goal[]>([]);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [showInstructions, setShowInstructions] = useState(false);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const selectedRef = useRef<string | undefined>(undefined);
  selectedRef.current = selectedId;

  const reload = useCallback(() => {
    getGoals().then(setGoals, (e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    const loadFactory = () =>
      getFactory().then(
        (loaded) => {
          setInfo(loaded);
          setStatus(loaded.status);
        },
        (e: Error) => setError(e.message),
      );
    loadFactory();
    reload();
    const loadTickets = () => getTickets().then(setTicketList, () => {});
    loadTickets();
    // The API refetches from Azure DevOps every few minutes; this picks that up.
    const ticketClock = setInterval(loadTickets, 60_000);
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    const stop = subscribe(
      (change) => {
        if (change.kind === "factory") {
          setStatus(change.status);
        } else if (change.kind === "goal") {
          setGoals((list) => (list.some((g) => g.id === change.goal.id) ? list.map((g) => (g.id === change.goal.id ? change.goal : g)) : [...list, change.goal]));
        } else if (change.event.goalId === selectedRef.current) {
          setEvents((list) => (list.some((e) => e.seq === change.event.seq) ? list : [...list, change.event]));
        }
      },
      (up) => {
        setLive(up);
        // Anything that changed while the stream was down is picked up here.
        if (up) {
          reload();
          loadFactory();
        }
      },
    );
    return () => {
      clearInterval(clock);
      clearInterval(ticketClock);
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
  const act = (action: () => Promise<unknown>) => action().catch((e: Error) => setError(e.message));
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
            <strong>{status?.running ?? "?"}</strong> of {status?.maxConcurrent ?? "?"} sessions
          </span>
          <span className="meter" title="Draft pull requests waiting for review. At the limit, no new session starts.">
            <strong>{status?.openPullRequests ?? "?"}</strong> of {status?.maxOpenPullRequests ?? "?"} in review
          </span>
          <span className="meter" title="Follow-up sessions: replies people had to give. In a dark factory this trends to zero; save repeated corrections as instructions.">
            <strong>{status?.followUps ?? "?"}</strong> follow-up{status?.followUps === 1 ? "" : "s"}
          </span>
          <button onClick={() => setShowInstructions(true)}>Instructions</button>
          <span className={live ? "dot live" : "dot"} title={live ? "Live updates on" : "Reconnecting"} />
          {status?.paused ? (
            <button onClick={() => act(() => resumeFactory().then(setStatus))}>Resume</button>
          ) : (
            <button onClick={() => act(() => pauseFactory(false).then(setStatus))} disabled={!status} title="Start no new session; running ones finish">
              Pause
            </button>
          )}
          <button className="primary" onClick={() => setCreating(true)} disabled={!info}>
            New ad hoc task
          </button>
        </div>
      </header>

      {status?.paused && (
        <div className="banner paused" role="status">
          <span>
            <strong>{status.by === "trigger" ? "Paused by a stop trigger." : "Paused."}</strong> {status.reason}
          </span>
          {status.running > 0 && (
            <button
              className="danger"
              onClick={() => {
                if (window.confirm(`Stop the ${status.running} running session${status.running === 1 ? "" : "s"}? Work they have not pushed is lost.`)) {
                  act(() => pauseFactory(true).then(setStatus));
                }
              }}
            >
              Stop running sessions
            </button>
          )}
        </div>
      )}
      {!status?.paused && status?.held && (
        <p className="banner held" role="status">
          Queued tasks are waiting: {status.held}.
        </p>
      )}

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
                {col.id === "plan" && <Tickets list={ticketList} now={now} onRefresh={() => refreshTickets().then(setTicketList, (e: Error) => setError(e.message))} />}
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

        {selected && (
          <Detail
            key={selected.id}
            goal={selected}
            events={events}
            onClose={() => setSelectedId(undefined)}
            onStop={() => {
              const what = selected.status === "running" ? "Stop this session? Work it has not pushed is lost." : "Remove this task from the queue?";
              if (window.confirm(what)) act(() => stopGoal(selected.id));
            }}
            onReply={(text, instruction) => replyToGoal(selected.id, text, instruction)}
            maxFollowUps={status?.maxFollowUps ?? 2}
          />
        )}
      </main>

      {showInstructions && <Instructions onClose={() => setShowInstructions(false)} />}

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

const SPRINT_KEY = "cf.tickets.currentSprintOnly";

function readSprintOnly(): boolean {
  try {
    return localStorage.getItem(SPRINT_KEY) !== "false";
  } catch {
    return true;
  }
}

/** The tickets assigned to you in Azure DevOps, from every project. Read only for now. */
function Tickets({ list, now, onRefresh }: { list: TicketList; now: number; onRefresh: () => Promise<unknown> }) {
  const [sprintOnly, setSprintOnly] = useState(readSprintOnly);
  const [open, setOpen] = useState<Ticket>();
  const [busy, setBusy] = useState(false);
  const groups = useMemo(() => ticketGroups(list.tickets, sprintOnly), [list.tickets, sprintOnly]);
  const allGroups = useMemo(() => ticketGroups(list.tickets, false).length, [list.tickets]);
  const toggle = (value: boolean) => {
    setSprintOnly(value);
    try {
      localStorage.setItem(SPRINT_KEY, String(value));
    } catch {
      // Remembering the choice is a convenience only.
    }
  };
  return (
    <div className="tickets">
      <div className="tickets-head">
        <label className="switch">
          <input type="checkbox" checked={sprintOnly} onChange={(e) => toggle(e.target.checked)} />
          Current sprint only
        </label>
        <button
          className="small"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onRefresh().finally(() => setBusy(false));
          }}
          title={list.fetchedAt ? `Fetched ${age(list.fetchedAt, now)} ago` : "Not fetched yet"}
        >
          {busy ? "Refreshing" : "Refresh"}
        </button>
      </div>
      {list.error && <p className="ticket-error" role="alert">Could not fetch tickets: {list.error}</p>}
      {!list.fetchedAt && !list.error && <p className="muted hint">Fetching your tickets…</p>}
      {list.fetchedAt && groups.length === 0 && (
        <p className="muted hint">
          {sprintOnly && allGroups > 0 ? `None in the current sprint (${allGroups} outside it).` : "No tickets assigned to you."}
        </p>
      )}
      {groups.map((group) => <TicketGroupCard key={group.item.id} group={group} onOpen={setOpen} />)}
      {open && <TicketModal ticket={open} onClose={() => setOpen(undefined)} />}
    </div>
  );
}

/** A PBI or Bug with its tasks. Yours are marked; other people's count towards the progress. */
function TicketGroupCard({ group, onOpen }: { group: TicketGroup; onOpen: (ticket: Ticket) => void }) {
  const { item, tasks, mine, done } = group;
  return (
    <div className={item.matched ? "card ticket group" : "card ticket group context"}>
      <button className="ticket-head" onClick={() => onOpen(item)} title="Show the details">
        {!item.matched && <span className="context-label">Your task{mine === 1 ? "" : "s"} in</span>}
        <span className="card-title">{item.title}</span>
        <span className="card-meta">
          <span className="ticket-id">#{item.id}</span> {item.type} · {item.state}
        </span>
        <span className="card-meta muted">
          {item.project}
          {item.sprint ? ` · ${item.sprint.name}` : " · no sprint"}
        </span>
      </button>
      {tasks.length > 0 && (
        <details className="ticket-tasks" open={mine > 0}>
          <summary>
            <span>
              {done} of {tasks.length} task{tasks.length === 1 ? "" : "s"} done{mine > 0 ? ` · ${mine} yours` : ""}
            </span>
            <span className="progress" aria-hidden="true">
              <span style={{ width: `${Math.round((done / tasks.length) * 100)}%` }} />
            </span>
          </summary>
          <ul>
            {tasks.map((task) => (
              <li key={task.id} className={[task.matched ? "mine" : "", task.done ? "done" : ""].join(" ").trim()}>
                <button onClick={() => onOpen(task)} title="Show the details">
                  <span className="ticket-id">#{task.id}</span>
                  <span className="task-title">{task.title}</span>
                  <span className="task-state">{task.matched ? "You · " : task.assignedTo ? `${task.assignedTo} · ` : ""}{task.state}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function Detail({ goal, events, maxFollowUps, onClose, onStop, onReply }: { goal: Goal; events: SessionEvent[]; maxFollowUps: number; onClose: () => void; onStop: () => void; onReply: (text: string, saveAsInstruction?: string) => Promise<unknown> }) {
  const pr = safeLink(goal.prUrl);
  return (
    <aside className="detail" aria-label="Goal">
      <div className="detail-head">
        <h2>{goal.title}</h2>
        <button onClick={onClose} aria-label="Close">
          Close
        </button>
      </div>
      <div className="detail-status">
        <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span>
        {pr && (
          <a href={pr} target="_blank" rel="noreferrer">
            Pull request
          </a>
        )}
        {(goal.status === "running" || goal.status === "queued") && (
          <button className="danger small" onClick={onStop}>
            {goal.status === "running" ? "Stop session" : "Remove from queue"}
          </button>
        )}
      </div>
      <details className="meta">
        <summary>Details</summary>
        <dl>
          <dt>Repository</dt>
          <dd>{goal.repoId}</dd>
          <dt>Tier</dt>
          <dd>{goal.tier}</dd>
          <dt>Branch</dt>
          <dd>
            <code>{goal.branch}</code>
          </dd>
          <dt>Sessions</dt>
          <dd>{goal.sessions ?? 0}</dd>
          {goal.prUrl && (
            <>
              <dt>Pull request</dt>
              <dd>{pr ? <a href={pr} target="_blank" rel="noreferrer">Open in Azure DevOps</a> : goal.prUrl}</dd>
            </>
          )}
        </dl>
      </details>
      <Chat goal={goal} events={events} maxFollowUps={maxFollowUps} onReply={onReply} />
    </aside>
  );
}

/** Instructions saved from replies. Every later session in the repository gets them, after the private instruction files. */
function Instructions({ onClose }: { onClose: () => void }) {
  const [list, setList] = useState<SavedInstruction[]>();
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const load = useCallback(() => getInstructions().then(setList, (e: Error) => setProblem(e.message)), []);
  useEffect(() => {
    dialog.current?.showModal();
    void load();
  }, [load]);
  return (
    <dialog ref={dialog} onClose={onClose} className="dialog">
      <h2>Saved instructions</h2>
      <p className="muted">
        Saved from replies on the board. Every later session in the repository gets them, after the private files in
        <code> instructions/</code>. A correction that keeps coming back belongs here, so you stop having to give it.
      </p>
      {problem && <p className="banner" role="alert">{problem}</p>}
      {list && list.length === 0 && <p className="muted">None yet. Tick "Also save as an instruction" when you reply.</p>}
      {list && list.length > 0 && (
        <ul className="instruction-list">
          {list.map((item) => (
            <li key={item.id}>
              <span className="tag muted">{item.repoId}</span>
              <span className="pre">{item.text}</span>
              <button
                className="danger small"
                onClick={() => {
                  if (window.confirm("Delete this instruction? Sessions started after this no longer get it.")) {
                    deleteInstruction(item.id).then(load, (e: Error) => setProblem(e.message));
                  }
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="dialog-actions">
        <button onClick={onClose}>Close</button>
      </div>
    </dialog>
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
