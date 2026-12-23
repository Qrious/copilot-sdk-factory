import { ReviewChip, ReviewPanel, ReviewPullRequest } from "./Review.tsx";
import { boardColumn } from "./review.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { PANEL_DEFAULT, clampPanel, savePanelWidth, savedPanelWidth } from "./panelWidth.ts";
import { FINAL_STATUSES, type Budget, type FactoryStatus, type Goal, type GoalStatus, type SessionEvent, type Stage, type Ticket, type TicketList, type Tier } from "@cf/shared/types";
import { Chat } from "./Chat.tsx";
import { STATUS, age, budgetText, safeLink } from "./format.ts";
import { FactoryView } from "./FactoryView.tsx";
import { RepoSelect } from "./RepoSelect.tsx";
import { Inbox } from "./Inbox.tsx";
import { ModelCards, ModelChip } from "./Model.tsx";
import { Metrics } from "./Metrics.tsx";
import { Office } from "./Office.tsx";
import { ticketGroups, type TicketGroup } from "./groups.ts";
import { TicketModal } from "./TicketModal.tsx";
import { NewDraft } from "./Draft.tsx";
import { AutoFix, Interactive, ReviewChoice, NO_START, StartBranch, startBody, type Start } from "./StartBranch.tsx";
import { setAutoFix, createTask, getFactory, getGoal, getGoals, getTickets, pauseFactory, refreshTickets, removeGoal, replyToGoal, resumeFactory, stopGoal, subscribe, type FactoryInfo } from "./api.ts";

const VIEWS = [
  { id: "work", title: "Work" },
  { id: "inbox", title: "Inbox" },
  { id: "metrics", title: "Metrics" },
  { id: "factory", title: "Factory" },
] as const;
type View = (typeof VIEWS)[number]["id"];

/** The view lives in the address (#/metrics), so a reload or a bookmark keeps it. */
function useView(): View {
  const read = (): View => {
    const id = window.location.hash.replace(/^#\/?/, "");
    return (VIEWS.find((v) => v.id === id)?.id ?? "work") as View;
  };
  const [view, setView] = useState<View>(read);
  useEffect(() => {
    const onHash = () => setView(read());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return view;
}

const COLUMNS: Array<{ id: Stage | "closed"; title: string; hint: string }> = [
  { id: "plan", title: "Plan", hint: "Your tickets, and proposals" },
  { id: "design", title: "Design", hint: "Specs and design" },
  { id: "build", title: "Build", hint: "Tasks and code" },
  { id: "test", title: "Test", hint: "Verify" },
  { id: "review", title: "Review", hint: "The AI review, then the pull request waiting for you" },
  { id: "closed", title: "Closed", hint: "The last 7 days: merged, abandoned, stopped, failed or no changes" },
];



/** The factory's mark: a saw-tooth roof. */
function Logo() {
  return (
    <svg className="logo" aria-hidden="true" width="26" height="26" viewBox="0 0 26 26">
      <rect width="26" height="26" rx="7" />
      <path d="M7 18V11l4 3v-3l4 3V8h4v10z" />
    </svg>
  );
}

/** A count against its limit, with one segment per place when the limit is small enough to draw. */
/** What the Copilot subscription has left, once a session has reported it. The whole sentence is in the tooltip. */
function BudgetMeter({ budget }: { budget?: Budget }) {
  const text = budgetText(budget);
  if (!budget || !text) return null;
  const left = budget.remainingPercent;
  const title = `${text}. Reported by a session ${age(budget.at, Date.now())} ago.`;
  if (left === undefined) return <span className="meter" title={title}><span><strong>{budget.unlimited ? "Unlimited" : budget.available?.toLocaleString("en")}</strong> budget{budget.unlimited ? "" : " left"}</span></span>;
  return (
    <span className="meter" title={title}>
      <span className="meter-level" aria-hidden="true"><i className={left < 10 ? "bad" : left < 25 ? "warn" : "ok"} style={{ width: `${Math.max(4, Math.min(100, left))}%` }} /></span>
      <span><strong>{Math.round(left)}%</strong> budget left</span>
    </span>
  );
}

function Meter({ value, max, label, tone, title }: { value?: number; max?: number; label: string; tone: "run" | "ok"; title: string }) {
  return (
    <span className="meter" title={title}>
      {value !== undefined && max !== undefined && max <= 10 && (
        <span className="meter-bar" aria-hidden="true">
          {Array.from({ length: max }, (_, i) => <i key={i} className={i < value ? `on ${tone}` : ""} />)}
        </span>
      )}
      <span><strong>{value ?? "?"}</strong>/{max ?? "?"} {label}</span>
    </span>
  );
}

const isClosed = (goal: Goal) => FINAL_STATUSES.includes(goal.status);
const column = boardColumn;



const OFFICE_KEY = "cf.work.office";

function readOffice(): boolean {
  try {
    return localStorage.getItem(OFFICE_KEY) === "true";
  } catch {
    return false;
  }
}

export function App() {
  const [info, setInfo] = useState<FactoryInfo>();
  const [status, setStatus] = useState<FactoryStatus>();
  const [ticketList, setTicketList] = useState<TicketList>({ tickets: [] });
  const [goals, setGoals] = useState<Goal[]>([]);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [panelWidth, setPanelWidth] = useState<number | undefined>(savedPanelWidth);
  const [creating, setCreating] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [office, setOffice] = useState(readOffice);
  const showOffice = (value: boolean) => {
    setOffice(value);
    try {
      localStorage.setItem(OFFICE_KEY, String(value));
    } catch {
      // Remembering the choice is a convenience only.
    }
  };
  const view = useView();
  const inboxCount = goals.filter((g) => g.status === "pr_open").length + (status?.paused && status.by === "trigger" ? 1 : 0);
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
    // Closed goals stay on the board for a week; older ones are in Metrics.
    const recent = now - 7 * 86_400_000;
    for (const goal of goals) {
      if (goal.removedAt) continue;
      if (column(goal) === "closed" && Date.parse(goal.updatedAt) < recent) continue;
      map.set(column(goal), [...(map.get(column(goal)) ?? []), goal]);
    }
    map.set("closed", (map.get("closed") ?? []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    return map;
  }, [goals, now]);

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <Logo />
          <h1>Copilot Factory</h1>
          <span className="org">{info ? info.organization.replace(/^https:\/\/(dev\.azure\.com\/)?/, "") : "Connecting"}</span>
        </div>
        <nav className="tabs" aria-label="Views">
          {VIEWS.map((v) => (
            <a key={v.id} href={`#/${v.id}`} className={view === v.id ? "tab on" : "tab"} aria-current={view === v.id ? "page" : undefined}>
              {v.title}
              {v.id === "inbox" && inboxCount > 0 && <span className="badge">{inboxCount}</span>}
            </a>
          ))}
        </nav>
        <div className="top-right">
          <Meter value={status?.running} max={status?.maxConcurrent} label="sessions" tone="run" title="Sessions running, out of the most that run at once" />
          <Meter value={status?.openPullRequests} max={status?.maxOpenPullRequests} label="in review" tone="ok" title="Draft pull requests waiting for review. At the limit, no new session starts." />
          <BudgetMeter budget={status?.budget} />
          <span className={live ? "live on" : "live"} role="status"><i aria-hidden="true" />{live ? "Live" : "Reconnecting"}</span>
          {status?.paused ? (
            <button onClick={() => act(() => resumeFactory().then(setStatus))}>Resume</button>
          ) : (
            <button onClick={() => act(() => pauseFactory(false).then(setStatus))} disabled={!status} title="Start no new session; running ones finish">
              Pause
            </button>
          )}
          {info?.tickets.create && (
            <button onClick={() => setDrafting(true)} title={`Paste a request and have a ${info.tickets.create.type} drafted from it`}>
              Draft a ticket
            </button>
          )}
          <button onClick={() => setReviewing(true)} disabled={!info} title="Have a pull request somebody opened themselves reviewed by a read-only session">
            Review a PR
          </button>
          <button className="primary" onClick={() => setCreating(true)} disabled={!info}>
            New task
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

      {view === "inbox" && (
        <Inbox
          info={info}
          goals={goals.filter((goal) => !goal.removedAt)}
          status={status}
          now={now}
          onOpen={(id) => {
            setSelectedId(id);
            window.location.hash = "#/work";
          }}
        />
      )}
      {view === "metrics" && <Metrics />}
      {view === "factory" && info && (
        <FactoryView info={info} status={status} tickets={ticketList} now={now} act={act} setStatus={setStatus} />
      )}

      {view === "work" && <main className={selected ? "layout with-detail" : "layout"} style={selected && panelWidth ? ({ "--detail-width": `${clampPanel(panelWidth, window.innerWidth)}px` } as CSSProperties) : undefined}>
        <div className="work">
        <div className="work-bar">
          <div className="segmented" role="group" aria-label="How Work is shown">
            <button className={office ? "" : "on"} aria-pressed={!office} onClick={() => showOffice(false)}>Board</button>
            <button className={office ? "on" : ""} aria-pressed={office} onClick={() => showOffice(true)}>Office</button>
          </div>
        </div>
        {office && <Office goals={goals} status={status} defaultModel={info?.models.default ?? "auto"} selectedId={selectedId} now={now} onSelect={setSelectedId} />}
        {!office && <section className="board" aria-label="Goals by stage">
          {COLUMNS.map((col) => {
            const list = byColumn.get(col.id) ?? [];
            // A stage with nothing in it folds to a rail, so the stages with work get the room.
            if (list.length === 0 && col.id !== "plan") {
              return (
                <div className="column rail" key={col.id} title={`${col.title}: ${col.hint}. Nothing here now.`}>
                  <span className="count">0</span>
                  <h2>{col.title}</h2>
                </div>
              );
            }
            return (
              <div className="column" key={col.id} title={col.hint}>
                <h2>
                  {col.title} <span className="count">{list.length}</span>
                </h2>
                {col.id === "plan" && (
                  <Tickets
                    list={ticketList}
                    now={now}
                    info={info}
                    goals={goals}
                    onRefresh={() => refreshTickets().then(setTicketList, (e: Error) => setError(e.message))}
                    onStarted={(goal) => {
                      reload();
                      setSelectedId(goal.id);
                    }}
                  />
                )}
                {list.map((goal) => (
                  <button key={goal.id} className={goal.id === selectedId ? "card selected" : "card"} onClick={() => setSelectedId(goal.id)}>
                    <span className="card-title">{goal.title}</span>
                    <span className="card-meta">
                      <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span>
                      <span className="muted"> · {age(goal.updatedAt, now)}</span>
                    </span>
                    <ReviewChip goal={goal} />
                    <span className="chips">
                      <span className="chip">{goal.repoId}</span>
                      <span className="chip">{goal.tier}</span>
                      {goal.openspec && <span className="chip" title={`Built from the OpenSpec change ${goal.openspec.changeId}`}>OpenSpec{goal.openspec.tasks ? ` ${goal.openspec.tasks.done}/${goal.openspec.tasks.total}` : ""}</span>}
                      {info && <ModelChip model={goal.model ?? info.models.default} />}
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
          {goals.length === 0 && <p className="empty muted">No goals yet. Start an ad hoc task to see a session run.</p>}
        </section>}
        </div>

        {selected && (
          <Detail
            key={selected.id}
            goal={selected}
            panelWidth={panelWidth}
            onResize={setPanelWidth}
            events={events}
            onClose={() => setSelectedId(undefined)}
            onStop={() => {
              const what = selected.status === "running" ? "Stop this session? Work it has not pushed is lost." : "Remove this task from the queue?";
              if (window.confirm(what)) act(() => stopGoal(selected.id));
            }}
            onRemove={() => {
              act(() => removeGoal(selected.id).then(reload));
              setSelectedId(undefined);
            }}
            onReply={(text, instruction, model) => replyToGoal(selected.id, text, instruction, model)}
            maxFollowUps={status?.maxFollowUps ?? 2}
            models={info?.models ?? { default: "auto", offered: ["auto"] }}
            info={info}
          />
        )}
      </main>}

      {reviewing && info && (
        <ReviewPullRequest
          info={info}
          onClose={() => setReviewing(false)}
          onCreated={(goal) => {
            setReviewing(false);
            setSelectedId(goal.id);
            reload();
          }}
        />
      )}
      {drafting && info && (
        <NewDraft
          info={info}
          onClose={() => setDrafting(false)}
          onCreated={(goal) => {
            setDrafting(false);
            setSelectedId(goal.id);
            reload();
          }}
        />
      )}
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
function Tickets({ list, now, info, goals, onRefresh, onStarted }: { list: TicketList; now: number; info?: FactoryInfo; goals: Goal[]; onRefresh: () => Promise<unknown>; onStarted: (goal: Goal) => void }) {
  const inFactory = useMemo(() => new Map(goals.filter((g) => g.workItemId !== undefined && !["merged", "abandoned", "stopped"].includes(g.status)).map((g) => [g.workItemId!, g])), [goals]);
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
      {groups.map((group) => <TicketGroupCard key={group.item.id} group={group} inFactory={inFactory} onOpen={setOpen} />)}
      {open && <TicketModal ticket={open} info={info} goals={goals} onClose={() => setOpen(undefined)} onStarted={onStarted} />}
    </div>
  );
}

/** A PBI or Bug with its tasks. Yours are marked; other people's count towards the progress. */
function InFactory({ goal }: { goal?: Goal }) {
  return goal ? <span className={`status ${goal.status} in-factory`} title="This work item has a goal in the factory">{STATUS[goal.status]}</span> : null;
}

function TicketGroupCard({ group, inFactory, onOpen }: { group: TicketGroup; inFactory: Map<number, Goal>; onOpen: (ticket: Ticket) => void }) {
  const { item, tasks, mine, done } = group;
  const open = tasks.filter((task) => !task.done);
  const finished = tasks.filter((task) => task.done);
  const row = (task: Ticket) => (
    <li key={task.id} className={[task.matched ? "mine" : "", task.done ? "done" : ""].join(" ").trim()}>
      <button onClick={() => onOpen(task)} title="Show the details">
        <span className="ticket-id">#{task.id}</span>
        <span className="task-title">{task.title}</span>
        <span className="task-state">{task.matched ? "You · " : task.assignedTo ? `${task.assignedTo} · ` : ""}{task.state} <InFactory goal={inFactory.get(task.id)} /></span>
      </button>
    </li>
  );
  return (
    <div className={item.matched ? "card ticket group" : "card ticket group context"}>
      <button className="ticket-head" onClick={() => onOpen(item)} title="Show the details">
        {!item.matched && <span className="context-label">Your task{mine === 1 ? "" : "s"} in</span>}
        <span className="card-title">{item.title}</span>
        <span className="card-meta">
          <span className="ticket-id">#{item.id}</span> {item.type} · {item.state} <InFactory goal={inFactory.get(item.id)} />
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
          {open.length > 0 && <ul>{open.map(row)}</ul>}
          {/* Finished tasks stay out of the way until asked for. */}
          {finished.length > 0 && (
            <details className="done-tasks">
              <summary>{finished.length} done</summary>
              <ul>{finished.map(row)}</ul>
            </details>
          )}
        </details>
      )}
    </div>
  );
}

/** The panel's left edge: drag it, or use the arrow keys, to make the conversation wider or narrower. A double click puts it back. */
function PanelResizer({ width, onResize }: { width: number | undefined; onResize: (width: number | undefined) => void }) {
  const drag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add("resizing");
    let latest = width;
    const move = (e: PointerEvent) => {
      latest = clampPanel(window.innerWidth - e.clientX, window.innerWidth);
      onResize(latest);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      document.body.classList.remove("resizing");
      savePanelWidth(latest);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };
  const keys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = clampPanel((width ?? event.currentTarget.parentElement?.offsetWidth ?? PANEL_DEFAULT) + (event.key === "ArrowLeft" ? 32 : -32), window.innerWidth);
    onResize(next);
    savePanelWidth(next);
  };
  const reset = () => {
    onResize(undefined);
    savePanelWidth(undefined);
  };
  return <div className="detail-resizer" role="separator" aria-orientation="vertical" aria-label="Resize the conversation panel" title="Drag to resize; double-click to reset" tabIndex={0} onPointerDown={drag} onKeyDown={keys} onDoubleClick={reset} />;
}

/** Auto-fix on a goal that is already there: the same switch as in the start form, kept on the goal. */
function AutoFixSwitch({ goal }: { goal: Goal }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const on = goal.autoFix === true;
  const change = (next: boolean) => {
    setBusy(true);
    setProblem("");
    // The goal itself comes back over the board's live connection.
    setAutoFix(goal.id, next).catch((e: Error) => setProblem(e.message)).finally(() => setBusy(false));
  };
  return (
    <>
      <label className="switch inline">
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => change(e.target.checked)} />
        {on ? "On: conflicts are rebased away and failed builds answered" : "Off: a conflict or a failed build waits for you"}
      </label>
      {problem && <span className="field-error"> {problem}</span>}
    </>
  );
}

function Detail({ goal, events, maxFollowUps, models, info, panelWidth, onResize, onClose, onStop, onRemove, onReply }: { goal: Goal; events: SessionEvent[]; maxFollowUps: number; models: FactoryInfo["models"]; info?: FactoryInfo; panelWidth: number | undefined; onResize: (width: number | undefined) => void; onClose: () => void; onStop: () => void; onRemove: () => void; onReply: (text: string, saveAsInstruction?: string, model?: string) => Promise<unknown> }) {
  const pr = safeLink(goal.prUrl);
  return (
    <aside className="detail" aria-label="Goal">
      <PanelResizer width={panelWidth} onResize={onResize} />
      <div className="detail-head">
        <h2>{goal.title}</h2>
        <button className="icon" onClick={onClose} aria-label="Close">
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M2 2l8 8M10 2l-8 8" /></svg>
        </button>
      </div>
      <div className="detail-status">
        <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span>
        <ModelChip model={goal.model ?? models.default} />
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
        {isClosed(goal) && (
          <button className="small" onClick={onRemove} title="Takes it off the board and out of the inbox. Metrics still counts it, and its pull request is left alone.">
            Remove from board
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
          {goal.startBranch && (
            <>
              <dt>Started from</dt>
              <dd>
                <code>{goal.startBranch}</code>
                {goal.sameBranch ? ", and continues on it" : ", on a branch of its own"}
                {goal.createFrom && (
                  <>
                    . Created for this task from <code>{/^[0-9a-f]{40}$/.test(goal.createFrom) ? goal.createFrom.slice(0, 10) : goal.createFrom}</code>
                  </>
                )}
              </dd>
            </>
          )}
          {goal.targetBranch && (
            <>
              <dt>Pull request into</dt>
              <dd><code>{goal.targetBranch}</code></dd>
            </>
          )}
          {!goal.reviewOnly && goal.status !== "merged" && goal.status !== "abandoned" && (
            <>
              <dt>Auto-fix</dt>
              <dd><AutoFixSwitch goal={goal} /></dd>
            </>
          )}
          {goal.noReview && (
            <>
              <dt>AI review</dt>
              <dd>Switched off for this task when it was started. Ask for one below when you want it.</dd>
            </>
          )}
          {goal.interactive && (
            <>
              <dt>Runs</dt>
              <dd>Interactive: its sessions stay open and wait for your messages</dd>
            </>
          )}
          <dt>Model</dt>
          <dd><code>{goal.model ?? models.default}</code>{goal.model ? "" : " (the factory's default)"}</dd>
          <dt>Branch</dt>
          <dd>
            <code>{goal.branch}</code>
          </dd>
          {goal.workItemId !== undefined && (
            <>
              <dt>Work item</dt>
              <dd>
                {safeLink(goal.workItemUrl) ? <a href={goal.workItemUrl} target="_blank" rel="noreferrer noopener">#{goal.workItemId}</a> : `#${goal.workItemId}`} {goal.workItemType}
                {goal.parentWorkItemId !== undefined && <span className="muted"> (in #{goal.parentWorkItemId})</span>}
              </dd>
            </>
          )}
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
      <ReviewPanel goal={goal} />
      <Chat goal={goal} events={events} maxFollowUps={maxFollowUps} models={models} info={info} onReply={onReply} />
    </aside>
  );
}

const TIER_CHOICES: Array<{ id: Tier; title: string; hint: string }> = [
  { id: "exploration", title: "Exploration", hint: "Any command inside the workspace." },
  { id: "routine", title: "Routine", hint: "Only git and the repository's declared commands." },
  { id: "critical", title: "Critical", hint: "The same rules as routine for now." },
];

function NewTask({ info, onClose, onCreated }: { info: FactoryInfo; onClose: () => void; onCreated: (goal: Goal) => void }) {
  const [repoId, setRepoId] = useState(info.repos[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tier, setTier] = useState<Tier>("exploration");
  const [model, setModel] = useState(info.models.default);
  const [start, setStart] = useState<Start>(NO_START);
  const [autoFix, setAutoFix] = useState(false);
  const [review, setReview] = useState(true);
  const [interactive, setInteractive] = useState(false);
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
    createTask({ repoId, title, description, tier, ...(model !== info.models.default ? { model } : {}), ...startBody(start, info.repos.find((repo) => repo.id === repoId)?.defaultBranch), ...(autoFix ? { autoFix: true } : {}), ...(review ? {} : { review: false }), ...(interactive ? { interactive: true } : {}) }).then(onCreated, (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    });
  };

  return (
    <dialog ref={dialog} onClose={onClose} className="dialog">
      <form onSubmit={submit}>
        <div className="dialog-head">
          <h2>New task</h2>
          <p className="muted">One session in the repository you pick. It pushes a branch and opens a draft pull request.</p>
        </div>
        <div className="field-row">
          <label>
            Repository
            <RepoSelect repos={info.repos} value={repoId} onChange={setRepoId} />
          </label>
          <label>
            Title
            <input value={title} onChange={(e) => setTitle(e.target.value)} minLength={3} maxLength={120} required autoFocus />
          </label>
        </div>
        <label>
          What should be done
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={5} minLength={10} required />
        </label>
        <ModelCards models={info.models} value={model} onChange={setModel} />
        <StartBranch repo={info.repos.find((repo) => repo.id === repoId)} value={start} onChange={setStart} />
        <Interactive value={interactive} onChange={setInteractive} />
        <AutoFix value={autoFix} onChange={setAutoFix} />
        <ReviewChoice repo={info.repos.find((repo) => repo.id === repoId)} value={review} interactive={interactive} onChange={setReview} />
        <fieldset className="choice">
          <legend>Tier</legend>
          <div className="segmented wide">
            {TIER_CHOICES.map((choice) => (
              <button type="button" key={choice.id} className={tier === choice.id ? "on" : ""} aria-pressed={tier === choice.id} onClick={() => setTier(choice.id)}>
                {choice.title}
              </button>
            ))}
          </div>
          <p className="field-hint">{TIER_CHOICES.find((choice) => choice.id === tier)?.hint}</p>
        </fieldset>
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
