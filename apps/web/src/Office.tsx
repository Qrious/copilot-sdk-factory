import { useEffect, useMemo, useRef, useState } from "react";
import type { FactoryStatus, Goal } from "@cf/shared/types";
import { STATUS } from "./format.ts";
import { officePlan, skinOf, stepTowards, type OfficePlan, type Point } from "./office.ts";
import { drawOffice, type Actor } from "./officeArt.ts";

const FRAME = 160;
const SPEED = 7;

/**
 * Work as an office: every goal is a character. Running sessions type at
 * desks (one desk per session the factory may run), queued goals wait on the
 * bench, open pull requests stand at review spots (one per pull request the
 * factory lets wait), and the fence is the room itself. The same goals as the
 * board, and a click opens the same panel.
 */
export function Office({ goals, status, defaultModel, selectedId, now, onSelect }: { goals: Goal[]; status?: FactoryStatus; defaultModel: string; selectedId?: string; now: number; onSelect: (id: string) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const desksBefore = useRef(new Map<string, number>());
  const positions = useRef(new Map<string, Point>());
  const frame = useRef(0);
  const [scale, setScale] = useState(2);

  const maxConcurrent = status?.maxConcurrent, maxOpenPullRequests = status?.maxOpenPullRequests;
  const plan = useMemo(
    () => (maxConcurrent === undefined || maxOpenPullRequests === undefined ? undefined : officePlan(goals, { maxConcurrent, maxOpenPullRequests }, now, desksBefore.current)),
    [goals, maxConcurrent, maxOpenPullRequests, now],
  );
  const inReview = plan?.seats.filter((seat) => seat.place === "review").length ?? 0;
  const held = !status?.paused && (Boolean(status?.held) || (plan !== undefined && inReview >= plan.reviewSpots));
  // The drawing loop reads these, so a change does not restart it.
  const live = useRef<{ plan?: OfficePlan; paused: boolean; held: boolean; selectedId?: string }>({ paused: false, held: false });
  live.current = { plan, paused: Boolean(status?.paused), held, selectedId };

  useEffect(() => {
    if (plan) desksBefore.current = new Map(plan.seats.filter((seat) => seat.place === "desk").map((seat) => [seat.goal.id, seat.index]));
  }, [plan]);

  const width = plan?.layout.width;
  useEffect(() => {
    const element = stage.current;
    if (!element || !width) return;
    // Whole and half steps keep the pixels square.
    const fit = () => setScale(Math.max(1, Math.min(4, Math.floor((element.clientWidth / width) * 2) / 2)));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [width]);

  useEffect(() => {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let first = true;
    const draw = (advance: boolean) => {
      const { plan: current, paused, held: holding, selectedId: selected } = live.current;
      const context = canvas.current?.getContext("2d");
      if (!current || !context) return;
      if (advance) frame.current++;
      const at = positions.current;
      const actors: Actor[] = current.seats.map((seat) => {
        // A goal new to the room walks in through the lobby door; on the first frame everyone is simply there.
        const from = at.get(seat.goal.id) ?? (first || still ? seat : current.layout.entry);
        const to = still ? seat : advance ? stepTowards(from, seat, SPEED) : from;
        at.set(seat.goal.id, to);
        const arrived = to.x === seat.x && to.y === seat.y;
        return { id: seat.goal.id, status: seat.goal.status, skin: skinOf(seat.goal.id), x: to.x, y: to.y, walking: !arrived, ...(seat.place === "desk" && arrived ? { desk: seat.index } : {}) };
      });
      for (const id of at.keys()) if (!current.seats.some((seat) => seat.goal.id === id)) at.delete(id);
      first = false;
      drawOffice(context, { layout: current.layout, actors, idle: current.idle, paused, held: holding, inReview: current.seats.filter((seat) => seat.place === "review").length, reviewSpots: current.reviewSpots, merged: current.merged, selectedId: selected }, frame.current);
    };
    draw(false);
    redraw.current = () => draw(false);
    if (still) return;
    const timer = setInterval(() => !document.hidden && draw(true), FRAME);
    return () => clearInterval(timer);
  }, []);
  // Without motion there is no loop, so a change draws itself.
  const redraw = useRef<() => void>(() => {});
  useEffect(() => redraw.current(), [plan, status?.paused, held, selectedId]);

  if (!plan) return <p className="muted office-empty">Connecting to the factory.</p>;
  const { layout, seats } = plan;
  const px = (n: number) => `${n * scale}px`;
  const running = seats.filter((seat) => seat.place === "desk").length;
  const queued = seats.filter((seat) => seat.place === "bench").length + plan.queuedHidden;
  const summary = [
    `${plan.desks} desk${plan.desks === 1 ? "" : "s"}, ${running} in use`,
    `${plan.reviewSpots} review spot${plan.reviewSpots === 1 ? "" : "s"}, ${inReview} taken`,
    `${queued} waiting${plan.queuedHidden ? ` (${plan.queuedHidden} not on the bench)` : ""}`,
    `${plan.merged} merged this week`,
    ...(plan.closedHidden ? [`${plan.closedHidden} more closed, on the board`] : []),
  ].join(" · ");
  const spots: Array<[x: number, y: number, w: number, h: number, title: string]> = [
    [layout.broker.x - 22, layout.broker.y - 2, 44, 34, "The broker: it holds every credential. Clones, pushes and pull requests all pass through it."],
    [layout.doorX - 16, 4, 78, 26, "The egress gateway: the only way out, and only to allowlisted hosts."],
    [layout.reviewX, 4, 100, 26, `Draft pull requests waiting for review (${inReview} of ${plan.reviewSpots}), and the ones merged this week (${plan.merged}).`],
    [layout.doorX - 18, layout.wallY, 36, 12, status?.paused ? "Paused: no new session starts." : held ? "No new session starts until there is room in review." : "The only door into the fenced room."],
    [layout.coffee.x, 20, 44, layout.room.height, plan.idle.length ? `${plan.desks - running} free desk${plan.desks - running === 1 ? "" : "s"}: nothing to do.` : "The coffee corner. Every desk is busy."],
  ];

  return (
    <section className="office" aria-label="Goals as an office">
      <p className="office-summary muted">{summary}</p>
      <div className="office-card">
        <div className="office-stage" ref={stage}>
          <div className={scale < 2.5 ? "office-room small" : "office-room"} style={{ width: px(layout.width), height: px(layout.height) }}>
            <canvas ref={canvas} width={layout.width} height={layout.height} aria-hidden="true" />
            {spots.map(([x, y, w, h, title]) => (
              <div key={title} className="office-spot" title={title} style={{ left: px(x), top: px(y), width: px(w), height: px(h) }} />
            ))}
            {seats.map((seat) => (
              <button
                key={seat.goal.id}
                className={`office-who ${seat.goal.status}${seat.goal.id === selectedId ? " selected" : ""}`}
                style={{ left: px(seat.x - 9), top: px(seat.y - 12), width: px(18), height: px(30) }}
                aria-label={`${seat.goal.title}: ${STATUS[seat.goal.status]}`}
                aria-pressed={seat.goal.id === selectedId}
                onClick={() => onSelect(seat.goal.id)}
              >
                <span className={seat.place === "desk" ? "office-tag below" : "office-tag right"} style={seat.place === "desk" ? { top: px(44), maxWidth: px(78) } : { top: px(13), left: px(17), maxWidth: px(70) }}>
                  <span className="office-tag-title"><span>{seat.goal.title}</span></span>
                  <span className="office-tag-meta">{seat.goal.repoId} · {seat.goal.model ?? defaultModel}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="office-legend">
        <span><span className="status queued">Queued</span> on the bench</span>
        <span><span className="status running">Session running</span> at a desk</span>
        <span><span className="status pr_open">Pull request open</span> at a review spot</span>
        <span><span className="status failed">Failed</span>, stopped, abandoned or no changes: in the corridor</span>
        <span><span className="status merged">Merged</span> a trophy on the shelf</span>
        <span className="muted">A free desk's robot is at the coffee machine.</span>
      </p>
      {goals.length === 0 && <p className="muted">No goals yet. Start an ad hoc task to see a session run.</p>}
    </section>
  );
}
