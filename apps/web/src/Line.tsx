import { useMemo, useState } from "react";
import type { FactoryStatus, Goal, Ticket, TicketList } from "@cf/shared/types";
import { STATUS, age } from "./format.ts";
import { ModelChip } from "./Model.tsx";
import { ticketGroups, type TicketGroup } from "./groups.ts";
import { TicketModal } from "./TicketModal.tsx";
import { LINE, lineColumn, lineSegments, lineStatus } from "./line.ts";
import type { Need } from "./needs.ts";
import { dismissNeed, type FactoryInfo } from "./api.ts";
import { DISMISS_REASON_LIMIT } from "@cf/shared/prStanding";

/** A goal's page on the board. */
export const goalHref = (id: string) => `#/work/${id}`;

/** How many things show in the strip before the rest is left to the Needs you tab. */
const STRIP = 6;

/** What waits for you, on top of the line: a card each, with the one thing to do about it. */
export function NeedsStrip({ needs, now }: { needs: Need[]; now: number }) {
  if (needs.length === 0) return null;
  return (
    <section className="needs" aria-label="Needs you">
      <div className="section-head">
        <h2>Needs you</h2>
        <span className="muted">{needs.length === 1 ? "1 thing" : `${needs.length} things`}. Everything else on the line is moving by itself.</span>
      </div>
      <div className="needs-cards">
        {needs.slice(0, STRIP).map((need) => (
          <div key={need.goalId} className={`card need ${need.tone}`}>
            <div className="need-top">
              <span className="need-label">{need.label}</span>
              <span className="muted mono">{age(need.since, now)}</span>
            </div>
            <span className="card-title">{need.title}</span>
            <span className="muted need-text">{need.text}</span>
            <div className="need-actions">
              <a className="button primary" href={goalHref(need.goalId)}>{need.action}</a>
              {need.link && <a className="button" href={need.link.href} target="_blank" rel="noreferrer noopener">{need.link.text}</a>}
              <Dismiss need={need} />
            </div>
          </div>
        ))}
      </div>
      {needs.length > STRIP && <a href="#/inbox">And {needs.length - STRIP} more under Needs you</a>}
    </section>
  );
}

/** Reasons that fit most of the time; one click takes the thing off with that reason. */
const REASONS = ["Waiting on someone else", "Already handled", "Not now"];

/**
 * Takes one thing off Needs you, with a reason. The reason is kept with the
 * goal and shown in its conversation; the thing is listed under Needs you as
 * set aside, where it can be put back. Something new on the goal shows again.
 */
export function Dismiss({ need }: { need: Pick<Need, "goalId" | "key" | "title"> }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const send = (why: string) => {
    if (!why.trim()) return;
    setBusy(true);
    setProblem(undefined);
    // The goal comes back changed over the board's live stream, and the card goes with it.
    dismissNeed(need.goalId, need.key, why.trim()).catch((error: Error) => {
      setProblem(error.message);
      setBusy(false);
    });
  };
  if (!open) return <button type="button" className="quiet dismiss-open" onClick={() => setOpen(true)} title="Take this off Needs you, with a reason">Dismiss</button>;
  return (
    <form
      className="dismiss"
      onSubmit={(e) => {
        e.preventDefault();
        send(reason);
      }}
    >
      <label>
        Why does this not need you?
        <input autoFocus value={reason} maxLength={DISMISS_REASON_LIMIT} onChange={(e) => setReason(e.target.value)} placeholder="Your reason" aria-label={`Reason for taking "${need.title}" off Needs you`} />
      </label>
      <span className="dismiss-reasons">
        {REASONS.map((why) => <button key={why} type="button" className="quiet" disabled={busy} onClick={() => send(why)}>{why}</button>)}
      </span>
      {problem && <p className="banner" role="alert">{problem}</p>}
      <span className="dismiss-actions">
        <button type="button" className="quiet" onClick={() => setOpen(false)}>Cancel</button>
        <button disabled={busy || !reason.trim()}>{busy ? "Taking it off" : "Take it off"}</button>
      </span>
    </form>
  );
}

/** The four steps of a goal as a row of segments: passed, where it is, not reached. */
export function Segments({ goal }: { goal: Goal }) {
  return (
    <span className="segments" aria-hidden="true">
      {lineSegments(goal).map((tone, i) => <i key={i} className={tone} />)}
    </span>
  );
}

function GoalCard({ goal, info }: { goal: Goal; info?: FactoryInfo }) {
  const status = lineStatus(goal);
  return (
    <a className="card goal-card" href={goalHref(goal.id)}>
      <span className="card-title">{goal.title}</span>
      <Segments goal={goal} />
      <span className={`line-status ${status.tone}`}>{status.text}</span>
      <span className="chips">
        <span className="chip">{goal.repoId}</span>
        {goal.interactive && <span className="chip" title="Its sessions stay open and wait for your messages">conversation</span>}
        {goal.openspec && <span className="chip" title={`Built from the OpenSpec change ${goal.openspec.changeId}`}>OpenSpec{goal.openspec.tasks ? ` ${goal.openspec.tasks.done}/${goal.openspec.tasks.total}` : ""}</span>}
        {info && goal.model && goal.model !== info.models.default && <ModelChip model={goal.model} />}
      </span>
    </a>
  );
}

/**
 * The line: your backlog on the left, then where each goal stands, then what
 * ended this week. A work item moves left to right.
 */
export function LineBoard({ goals, tickets, status, info, now, onRefresh, onStarted }: { goals: Goal[]; tickets: TicketList; status?: FactoryStatus; info?: FactoryInfo; now: number; onRefresh: () => Promise<unknown>; onStarted: (goal: Goal) => void }) {
  const byColumn = useMemo(() => {
    const map = new Map<string, Goal[]>();
    // Closed goals stay on the line for a week; older ones are in Metrics.
    const recent = now - 7 * 86_400_000;
    for (const goal of goals) {
      if (goal.removedAt) continue;
      const column = lineColumn(goal);
      if (column === "done" && Date.parse(goal.updatedAt) < recent) continue;
      map.set(column, [...(map.get(column) ?? []), goal]);
    }
    map.set("done", (map.get("done") ?? []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    return map;
  }, [goals, now]);
  const done = byColumn.get("done") ?? [];
  const merged = done.filter((goal) => goal.status === "merged").length;

  return (
    <section className="line" aria-label="The line">
      <div className="section-head">
        <h2>The line</h2>
        <span className="muted">A work item moves left to right. Each card shows where it is.</span>
      </div>
      <div className="board">
        <div className="column backlog" title={info?.workItems === false ? "Work items come from Azure DevOps, which this factory does not use" : "Your tickets in Azure DevOps"}>
          <h3 className="col-head"><span>Backlog</span></h3>
          <Tickets list={tickets} now={now} info={info} goals={goals} onRefresh={onRefresh} onStarted={onStarted} />
        </div>
        {LINE.map((col) => {
          const list = byColumn.get(col.id) ?? [];
          // A step with nothing in it folds to a rail, so the steps with work get the room.
          if (list.length === 0) {
            return (
              <div className="column rail" key={col.id} title={`${col.title}: ${col.hint}. Nothing here now.`}>
                <span className="count">0</span>
                <h3>{col.title}</h3>
              </div>
            );
          }
          return (
            <div className="column" key={col.id} title={col.id === "yours" && status ? `${col.hint}. ${status.openPullRequests} of at most ${status.maxOpenPullRequests} pull requests are open` : col.hint}>
              <h3 className="col-head">
                <span>{col.title}</span>
                <span>{list.length}</span>
              </h3>
              {col.id !== "done" && list.map((goal) => <GoalCard key={goal.id} goal={goal} info={info} />)}
              {col.id === "done" && (
                <div className="card done-list">
                  {list.map((goal) => {
                    const state = lineStatus(goal);
                    return (
                      <a key={goal.id} href={goalHref(goal.id)}>
                        <span>{goal.title}</span>
                        <span className={`line-status ${state.tone}`}>{state.text.toLowerCase()}</span>
                      </a>
                    );
                  })}
                  <a className="done-more" href="#/learning">{merged} of {list.length} merged. See what the factory learned</a>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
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
      {/* Without work items there is nothing to filter or fetch. */}
      {info?.workItems !== false && <div className="tickets-head">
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
      </div>}
      {list.error && <p className="ticket-error" role="alert">Could not fetch tickets: {list.error}</p>}
      {!list.fetchedAt && !list.error && <p className="muted hint">Fetching your tickets…</p>}
      {list.fetchedAt && groups.length === 0 && info?.workItems === false && (
        <p className="muted hint">This factory has no Azure DevOps, so it lists no work items. Start work with New task.</p>
      )}
      {list.fetchedAt && groups.length === 0 && info?.workItems !== false && (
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

const READY: Record<NonNullable<Ticket["readiness"]>["level"], { label: string; tone: string }> = {
  ready: { label: "Ready", tone: "ok" },
  thin: { label: "Thin", tone: "warn" },
  vague: { label: "Vague", tone: "bad" },
};

/** What the item's own fields say about building from it, on its card in the backlog. */
function ReadyLine({ ticket }: { ticket: Ticket }) {
  if (!ticket.readiness) return null;
  const { level, criteria, notes } = ticket.readiness;
  return (
    <span className={`ready-line ${READY[level].tone}`} title="What the item's own fields say about building from it. Open it to start.">
      <i aria-hidden="true" />
      {READY[level].label} · {level === "ready" && criteria > 0 ? `${criteria} criteri${criteria === 1 ? "on" : "a"}` : notes.slice(0, 2).join(", ")}
    </span>
  );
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
        {item.matched && !inFactory.has(item.id) && <ReadyLine ticket={item} />}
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

