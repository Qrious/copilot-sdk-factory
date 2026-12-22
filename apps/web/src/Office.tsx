import { useEffect, useMemo, useRef, useState } from "react";
import type { FactoryStatus, Goal } from "@cf/shared/types";
import { STATUS, budgetText, usageText } from "./format.ts";
import { chairOf, headingOf, officePlan, officeRoute, officeScreen, skinOf, stepWalkers, type Walker, type OfficePlan, type Point } from "./office.ts";
import { drawOffice, type Actor } from "./officeArt.ts";
import { loadSprites, type Sprites } from "./officeSprites.ts";

const FRAME = 160;
/** Tiles a walking character covers in a frame. */
const SPEED = 0.4;
/** Canvas pixels for each pixel of the room, so it stays sharp when scaled up and on dense screens. */
const DENSITY = 2;

/**
 * Work as an office: every goal is a person. Running sessions type at desks
 * behind glass (one desk per session the factory may run), queued goals wait
 * by the sofa, open pull requests stand at review desks (one per pull request
 * the factory lets wait), and the glass is the fence. The same goals as the
 * board, and a click opens the same panel.
 */
export function Office({ goals, status, defaultModel, selectedId, now, onSelect }: { goals: Goal[]; status?: FactoryStatus; defaultModel: string; selectedId?: string; now: number; onSelect: (id: string) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const desksBefore = useRef(new Map<string, number>());
  /** Where everyone is, where they are going and what is left of their way. */
  const walkers = useRef(new Map<string, Walker>());
  const frame = useRef(0);
  const [scale, setScale] = useState(1);
  /** Where the people still on their way are, so their button and label go with them and do not wait at the desk. */
  const [onWay, setOnWay] = useState<Record<string, Point>>({});
  const sprites = useRef<Sprites | undefined>(undefined);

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

  const layout = plan?.layout;
  const screen = useMemo(() => (layout ? officeScreen(layout) : undefined), [layout]);
  const width = screen?.width;
  useEffect(() => {
    const element = stage.current;
    if (!element || !width) return;
    const fit = () => setScale(Math.max(0.7, Math.min(DENSITY, element.clientWidth / width)));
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
      const art = sprites.current;
      if (!current || !context || !art) return;
      context.setTransform(DENSITY, 0, 0, DENSITY, 0, 0);
      if (advance) frame.current++;
      // Everyone's walk, in a fixed order, so the same person goes first every frame.
      const before = walkers.current, seats = [...current.seats].sort((a, b) => (a.goal.id < b.goal.id ? -1 : 1));
      let all: Walker[] = seats.map((seat) => {
        // Someone with a desk walks to its chair, round the desk.
        const known = before.get(seat.goal.id), to = seat.place === "desk" ? chairOf(seat) : { x: seat.x, y: seat.y };
        // A goal new to the room walks in through the lobby door; on the first frame everyone is simply there.
        const at = known?.at ?? (first || still ? to : current.layout.entry);
        if (still) return { id: seat.goal.id, at: to, to, way: [] };
        // The way there goes round the furniture and through the gap in the glass. It is worked out when the goal's place changes.
        return known && known.to.x === to.x && known.to.y === to.y ? known : { id: seat.goal.id, at, to, way: officeRoute(current.layout, at, to) };
      });
      if (advance && !still) all = stepWalkers(current.layout, all, SPEED);
      walkers.current = new Map(all.map((walker) => [walker.id, walker]));
      const actors: Actor[] = seats.map((seat, i) => {
        const walker = all[i]!, arrived = walker.way.length === 0;
        // Facing where the next step goes. Someone waiting for another to pass stands and faces us.
        const moving = !arrived && !walker.waited;
        return { id: walker.id, status: seat.goal.status, skin: skinOf(walker.id), x: walker.at.x, y: walker.at.y, walking: !arrived, ...(moving ? { heading: headingOf(walker.at, walker.way[0] ?? walker.to) } : {}), ...(seat.place === "desk" && arrived ? { desk: seat.index } : {}) };
      });
      first = false;
      const walking = Object.fromEntries(all.filter((walker) => walker.way.length > 0).map((walker) => [walker.id, walker.at]));
      setOnWay((was) => (Object.keys(was).length === 0 && Object.keys(walking).length === 0 ? was : walking));
      drawOffice(context, { layout: current.layout, screen: officeScreen(current.layout), actors, idle: current.idle, paused, held: holding, inReview: current.seats.filter((seat) => seat.place === "review").length, reviewSpots: current.reviewSpots, merged: current.merged, selectedId: selected }, art, frame.current);
    };
    sprites.current = loadSprites(() => draw(false));
    redraw.current = () => draw(false);
    if (still) return;
    const timer = setInterval(() => !document.hidden && draw(true), FRAME);
    return () => clearInterval(timer);
  }, []);
  // Without motion there is no loop, so a change draws itself.
  const redraw = useRef<() => void>(() => {});
  useEffect(() => redraw.current(), [plan, status?.paused, held, selectedId]);

  if (!plan || !layout || !screen) return <p className="muted office-empty">Connecting to the factory.</p>;
  const { seats } = plan;
  const px = (n: number) => `${n * scale}px`;
  const running = seats.filter((seat) => seat.place === "desk").length;
  const queued = seats.filter((seat) => seat.place === "bench").length + plan.queuedHidden;
  // The subscription's budget, as a session last reported it.
  const budget = budgetText(status?.budget);
  const summary = [
    `${plan.desks} desk${plan.desks === 1 ? "" : "s"}, ${running} in use`,
    `${plan.reviewSpots} review desk${plan.reviewSpots === 1 ? "" : "s"}, ${inReview} taken`,
    `${queued} waiting${plan.queuedHidden ? ` (${plan.queuedHidden} not in the lobby)` : ""}`,
    `${plan.merged} merged this week`,
    ...(plan.closedHidden ? [`${plan.closedHidden} more closed, on the board`] : []),
    ...(budget ? [budget] : []),
  ].join(" · ");
  /** A box on the room around a floor point: so far left of it and above it, so wide and high. */
  const box = (x: number, y: number, left: number, up: number, w: number, h: number) => {
    const [sx, sy] = screen.at(x, y);
    return { left: px(sx - left), top: px(sy - up), width: px(w), height: px(h) };
  };
  const free = plan.desks - running;
  const spots: Array<[style: ReturnType<typeof box>, title: string]> = [
    [box(layout.doorX + 1.6, 0, 0, 100, 105, 80), "The egress gateway: the only way out, and only to allowlisted hosts."],
    [box(layout.reviewX + 2, 0, 50, 100, 130, 110), `Draft pull requests waiting for review (${inReview} of ${plan.reviewSpots}), and the ones merged this week (${plan.merged}).`],
    [box(layout.doorX + 1, layout.corridorY, 30, 60, 60, 70), status?.paused ? "Paused: no new session starts." : held ? "No new session starts until there is room in review." : "The only gap in the glass: the way into the fenced room."],
    [box(layout.coffee.x + 1, 0.6, 45, 80, 90, 95), plan.idle.length ? `${free} free desk${free === 1 ? "" : "s"}: nothing to do.` : "The coffee corner. Every desk is busy."],
  ];

  return (
    <section className="office" aria-label="Goals as an office">
      <p className="office-summary muted">{summary}</p>
      <div className="office-card">
        <div className="office-stage" ref={stage}>
          <div className={scale < 1.2 ? "office-room small" : "office-room"} style={{ width: px(screen.width), height: px(screen.height) }}>
            <canvas ref={canvas} width={Math.ceil(screen.width * DENSITY)} height={Math.ceil(screen.height * DENSITY)} aria-hidden="true" />
            {spots.map(([style, title]) => (
              <div key={title} className="office-spot" title={title} style={style} />
            ))}
            {seats.map((seat) => {
              // A session's box covers its desk once they sit there; anyone else's covers the person, also on the way.
              const walking = onWay[seat.goal.id], desk = seat.place === "desk" && !walking;
              const style = desk ? box(seat.x + 1, seat.y + 0.5, 46, 78, 92, 100) : box(walking?.x ?? seat.x, walking?.y ?? seat.y, 22, 76, 44, 80);
              return (
                <button
                  key={seat.goal.id}
                  className={`office-who ${seat.goal.status}${seat.goal.id === selectedId ? " selected" : ""}`}
                  style={style}
                  aria-label={`${seat.goal.title}: ${STATUS[seat.goal.status]}`}
                  aria-pressed={seat.goal.id === selectedId}
                  onClick={() => onSelect(seat.goal.id)}
                >
                  <span className={desk ? "office-tag below" : "office-tag right"} style={desk ? { top: px(104), maxWidth: px(150) } : { top: px(34), left: px(40), maxWidth: px(150) }}>
                    <span className="office-tag-title"><span>{seat.goal.title}</span></span>
                    {usageText(seat.goal.usage) && <span className="office-tag-cost">{usageText(seat.goal.usage)}</span>}
                    <span className="office-tag-meta">{seat.goal.repoId} · {seat.goal.model ?? defaultModel}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <p className="office-legend">
        <span><span className="status queued">Queued</span> in the lobby</span>
        <span><span className="status running">Session running</span> at a desk behind the glass</span>
        <span><span className="status waiting">Waiting for you</span> in the lobby too</span>
        <span><span className="status pr_open">Pull request open</span> at a review desk</span>
        <span><span className="status failed">Failed</span>, stopped, abandoned or no changes: in the corridor</span>
        <span><span className="status merged">Merged</span> a trophy on the shelf</span>
        <span className="muted">The ring someone stands in has the colour of their status. A free desk's owner is at the coffee machine.</span>
      </p>
      {goals.length === 0 && <p className="muted">No goals yet. Start an ad hoc task to see a session run.</p>}
    </section>
  );
}
