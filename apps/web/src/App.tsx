import { ReviewPullRequest } from "./Review.tsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Budget, FactoryStatus, Goal, SessionEvent, TicketList } from "@cf/shared/types";
import type { Metrics as MetricsData } from "@cf/shared/metrics";
import { age, budgetText } from "./format.ts";
import { FactoryView } from "./FactoryView.tsx";
import { Inbox } from "./Inbox.tsx";
import { Learning } from "./Learning.tsx";
import { Metrics } from "./Metrics.tsx";
import { NewDraft } from "./Draft.tsx";
import { NewTask } from "./NewTask.tsx";
import { LineBoard, NeedsStrip, goalHref } from "./Line.tsx";
import { GoalScreen } from "./GoalScreen.tsx";
import { needsYou } from "./needs.ts";
import { autonomyTrend } from "./autonomy.ts";
import { VIEWS, readRoute } from "./route.ts";
import { applyTheme, savedTheme, systemTheme, type Theme } from "./theme.ts";
import { getFactory, getGoal, getGoals, getMetrics, getTickets, pauseFactory, refreshTickets, removeGoal, replyToGoal, resumeFactory, stopGoal, subscribe, type FactoryInfo } from "./api.ts";

/** The view lives in the address, so a reload or a bookmark keeps it. */
function useRoute() {
  const [route, setRoute] = useState(() => readRoute(window.location.hash));
  useEffect(() => {
    const onHash = () => setRoute(readRoute(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return route;
}

/** The factory's mark: a saw-tooth roof. */
function Logo() {
  return (
    <svg className="logo" aria-hidden="true" width="26" height="26" viewBox="0 0 26 26">
      <rect width="26" height="26" rx="7" />
      <path d="M7 18V11l4 3v-3l4 3V8h4v10z" />
    </svg>
  );
}

/** What the Copilot subscription has left, as a ring, once a session has reported it. The whole sentence is in the tooltip. */
function BudgetGauge({ budget }: { budget?: Budget }) {
  const text = budgetText(budget);
  if (!budget || !text) return null;
  const left = budget.remainingPercent;
  const title = `${text}. Reported by a session ${age(budget.at, Date.now())} ago.`;
  if (left === undefined) return <span className="meter" title={title}><strong>{budget.unlimited ? "Unlimited" : budget.available?.toLocaleString("en")}</strong> budget{budget.unlimited ? "" : " left"}</span>;
  return (
    <span className="gauge" role="img" aria-label={text} title={title}>
      <i className={left < 10 ? "bad" : left < 25 ? "warn" : "ok"} style={{ "--v": Math.max(0, Math.min(100, left)) } as CSSProperties} />
      <strong>{Math.round(left)}%</strong>
    </span>
  );
}

/** Light or dark. It shows what the page is in now; a click on the other one picks it for this browser. */
function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => savedTheme() ?? systemTheme());
  const pick = (next: Theme) => {
    applyTheme(next);
    setTheme(next);
  };
  return (
    <div className="theme-toggle" role="group" aria-label="Appearance">
      <button className={theme === "dark" ? "on" : ""} aria-pressed={theme === "dark"} aria-label="Dark appearance" title="Dark" onClick={() => pick("dark")}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><path d="M13.5 9.8A6 6 0 0 1 6.2 2.5a6 6 0 1 0 7.3 7.3z" fill="currentColor" /></svg>
      </button>
      <button className={theme === "light" ? "on" : ""} aria-pressed={theme === "light"} aria-label="Light appearance" title="Light" onClick={() => pick("light")}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><circle cx="8" cy="8" r="3.2" fill="currentColor" /><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6 13 13M3 13l1.4-1.4M11.6 4.4 13 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" /></svg>
      </button>
    </div>
  );
}

/** The share of merged goals that took nothing of you, lately, and whether that is going up. Leads to Learning. */
function AutonomyPill({ metrics }: { metrics?: MetricsData }) {
  const trend = useMemo(() => (metrics ? autonomyTrend(metrics.weekly) : undefined), [metrics]);
  if (!trend || trend.share === undefined) return null;
  const change = trend.change;
  const title = `${trend.alone} of the ${trend.merged} pull requests merged in the last 4 weeks took nothing of you${change === undefined ? "" : change === 0 ? ", the same share as the 4 weeks before" : `, ${Math.abs(change)} point${Math.abs(change) === 1 ? "" : "s"} ${change > 0 ? "up" : "down"} on the 4 weeks before`}.`;
  return (
    <a className="autonomy" href="#/learning" title={title}>
      <span className="muted">Autonomy</span>
      <strong>{Math.round(trend.share * 100)}%</strong>
      {change !== undefined && change !== 0 && <span className={change > 0 ? "up" : "down"}>{change > 0 ? "+" : "−"}{Math.abs(change)}</span>}
    </a>
  );
}

/** The less used ways to start something, behind one button. */
function MoreMenu({ info, onDraft, onReview }: { info?: FactoryInfo; onDraft: () => void; onReview: () => void }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const run = (action: () => void) => () => {
    if (menu.current) menu.current.open = false;
    action();
  };
  return (
    <details className="more" ref={menu}>
      <summary aria-label="More: draft a ticket, review a pull request" title="More">···</summary>
      <div className="more-menu">
        {info?.tickets.create && (
          <button onClick={run(onDraft)}>
            <strong>Draft a ticket</strong>
            <span className="muted">Paste a request and have a {info.tickets.create.type} drafted from it</span>
          </button>
        )}
        <button onClick={run(onReview)} disabled={!info}>
          <strong>Review a pull request</strong>
          <span className="muted">One somebody opened themselves, by a session that only reads</span>
        </button>
      </div>
    </details>
  );
}

export function App() {
  const [info, setInfo] = useState<FactoryInfo>();
  const [status, setStatus] = useState<FactoryStatus>();
  const [ticketList, setTicketList] = useState<TicketList>({ tickets: [] });
  const [goals, setGoals] = useState<Goal[]>([]);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [metrics, setMetrics] = useState<MetricsData>();
  const [creating, setCreating] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const { view, goalId: selectedId } = useRoute();
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const selectedRef = useRef<string | undefined>(undefined);
  selectedRef.current = selectedId;
  const open = (id: string | undefined) => {
    window.location.hash = id ? goalHref(id) : "#/work";
  };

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
    // The number in the top bar is a convenience: without it the bar is only shorter.
    const loadMetrics = () => getMetrics(8).then(setMetrics, () => {});
    loadMetrics();
    // The API refetches from Azure DevOps every few minutes; this picks that up.
    const ticketClock = setInterval(loadTickets, 60_000);
    const metricsClock = setInterval(loadMetrics, 10 * 60_000);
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
      clearInterval(metricsClock);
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
  const needs = useMemo(() => needsYou(goals, now), [goals, now]);
  const needsCount = needs.length + (status?.paused && status.by === "trigger" ? 1 : 0);
  const started = (goal: Goal) => {
    reload();
    open(goal.id);
  };

  return (
    <div className="app">
      <div className={selected ? "win fit" : "win"}>
        <header className="top">
          <div className="brand">
            <Logo />
            <h1>Copilot Factory</h1>
            <span className="org">{info ? (info.organization || info.github?.url || "").replace(/^https:\/\/(dev\.azure\.com\/)?/, "") : "Connecting"}</span>
          </div>
          <nav className="tabs" aria-label="Views">
            {VIEWS.map((v) => (
              <a key={v.id} href={`#/${v.id}`} className={view === v.id ? "tab on" : "tab"} aria-current={view === v.id && !selected ? "page" : undefined}>
                {v.title}
                {v.id === "inbox" && needsCount > 0 && <span className="badge">{needsCount}</span>}
              </a>
            ))}
          </nav>
          <div className="top-right">
            <ThemeToggle />
            <AutonomyPill metrics={metrics} />
            <span className="meter" title="Sessions running, out of the most that run at once"><strong>{status?.running ?? "?"}</strong>/{status?.maxConcurrent ?? "?"} sessions</span>
            <BudgetGauge budget={status?.budget} />
            <span className={live ? "live on" : "live"} role="status" title={live ? "The board is following the factory live" : "The connection is down; trying again"}><i aria-hidden="true" />{live ? <span className="sr">Live</span> : "Reconnecting"}</span>
            {status?.paused ? (
              <button onClick={() => act(() => resumeFactory().then(setStatus))}>Resume</button>
            ) : (
              <button onClick={() => act(() => pauseFactory(false).then(setStatus))} disabled={!status} title="Start no new session; running ones finish">
                Pause
              </button>
            )}
            <MoreMenu info={info} onDraft={() => setDrafting(true)} onReview={() => setReviewing(true)} />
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

        {view === "inbox" && <Inbox info={info} goals={goals.filter((goal) => !goal.removedAt)} status={status} now={now} onOpen={open} />}
        {view === "learning" && <Learning metrics={metrics} />}
        {view === "metrics" && <Metrics />}
        {view === "factory" && info && <FactoryView info={info} status={status} tickets={ticketList} now={now} act={act} setStatus={setStatus} />}

        {view === "work" && !selected && (
          <main className="line-page">
            <NeedsStrip needs={needs} now={now} />
            <LineBoard
              goals={goals}
              tickets={ticketList}
              status={status}
              info={info}
              now={now}
              onRefresh={() => refreshTickets().then(setTicketList, (e: Error) => setError(e.message))}
              onStarted={started}
            />
            {goals.length === 0 && <p className="empty-state">No goals yet. Start a work item from the backlog, or a new task, to see a session run.</p>}
          </main>
        )}
        {view === "work" && selectedId && !selected && goals.length > 0 && (
          <main className="line-page">
            <p className="empty-state">There is no goal at this address any more. <a href="#/work">Back to the line</a></p>
          </main>
        )}
        {view === "work" && selected && (
          <GoalScreen
            key={selected.id}
            goal={selected}
            events={events}
            onStop={() => {
              const what = selected.status === "running" ? "Stop this session? Work it has not pushed is lost." : "Remove this task from the queue?";
              if (window.confirm(what)) act(() => stopGoal(selected.id));
            }}
            onRemove={() => {
              act(() => removeGoal(selected.id).then(reload));
              open(undefined);
            }}
            onReply={(text, instruction, model) => replyToGoal(selected.id, text, instruction, model)}
            maxFollowUps={status?.maxFollowUps ?? 2}
            models={info?.models ?? { default: "auto", offered: ["auto"] }}
            info={info}
          />
        )}
      </div>

      {reviewing && info && (
        <ReviewPullRequest
          info={info}
          onClose={() => setReviewing(false)}
          onCreated={(goal) => {
            setReviewing(false);
            started(goal);
          }}
        />
      )}
      {drafting && info && (
        <NewDraft
          info={info}
          onClose={() => setDrafting(false)}
          onCreated={(goal) => {
            setDrafting(false);
            started(goal);
          }}
        />
      )}
      {creating && info && (
        <NewTask
          info={info}
          onClose={() => setCreating(false)}
          onCreated={(goal) => {
            setCreating(false);
            started(goal);
          }}
        />
      )}
    </div>
  );
}
