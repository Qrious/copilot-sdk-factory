import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Metrics as MetricsData } from "@cf/shared/metrics";
import { getMetrics } from "./api.ts";

/**
 * The Metrics view: whether the factory is getting faster, better and darker
 * (fewer touches by a person per merged pull request). Computed by the API
 * from the goals and events it records.
 *
 * Charts are plain SVG: one axis each, thin marks, a hover tooltip on every
 * mark, a legend wherever there are two or more series, and a table view.
 */

const PERIODS = [4, 8, 12, 26] as const;

export function hours(value: number | undefined): string {
  if (value === undefined) return "–";
  if (value < 1) return `${Math.round(value * 60)} min`;
  if (value < 48) return `${value.toFixed(value < 10 ? 1 : 0)} h`;
  return `${(value / 24).toFixed(1)} d`;
}
const pct = (value: number | undefined) => (value === undefined ? "–" : `${Math.round(value * 100)}%`);
const num = (value: number | undefined, digits = 0) => (value === undefined ? "–" : value.toLocaleString(undefined, { maximumFractionDigits: digits }));
const weekLabel = (week: string) => new Date(`${week}T00:00:00Z`).toLocaleDateString([], { day: "numeric", month: "short", timeZone: "UTC" });

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(el);
    setWidth(Math.floor(el.getBoundingClientRect().width));
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** Every how-many-th label fits along an axis, given the space per point. */
function labelStep(space: number, labelWidth = 48): number {
  return Math.max(1, Math.ceil(labelWidth / Math.max(1, space)));
}

/** Rounded maximum and evenly spaced ticks for a value axis from zero. */
function niceTicks(max: number, count = 4): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw)!;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}

/** A bar path with a 4px rounded data end and a square baseline. */
function barPath(x: number, y: number, width: number, height: number): string {
  const r = Math.min(4, width / 2, height);
  return `M${x},${y + height} V${y + r} Q${x},${y} ${x + r},${y} H${x + width - r} Q${x + width},${y} ${x + width},${y + r} V${y + height} Z`;
}

function Tooltip({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <div className="viz-tooltip" style={{ left: x, top: y }} role="status">
      {children}
    </div>
  );
}

const PAD = { top: 12, right: 16, bottom: 26, left: 40 };
const HEIGHT = 200;

/** Merged pull requests per week: one series, so no legend; the title names it. */
/** How much of a person a merged goal took, in the order the bars are stacked. */
const LEVELS = [
  { key: "alone", name: "Ran alone", cls: "s1" },
  { key: "assisted", name: "You answered a question", cls: "s2" },
  { key: "steppedIn", name: "You stepped in", cls: "s3" },
] as const;

export function ColumnChart({ weeks }: { weeks: MetricsData["weekly"] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number>();
  const ticks = niceTicks(Math.max(1, ...weeks.map((w) => w.merged)));
  const max = ticks.at(-1)!;
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const band = plotW / Math.max(1, weeks.length);
  const barW = Math.min(24, band * 0.6);
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  return (
    <div className="viz" ref={ref} onMouseLeave={() => setHover(undefined)}>
      {width > 0 && (
        <svg width={width} height={HEIGHT} role="img" aria-label="Merged pull requests per week, by how much of a person they took">
          {ticks.map((t) => (
            <g key={t}>
              <line className={t === 0 ? "viz-baseline" : "viz-grid"} x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} />
              <text className="viz-tick" x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end">{t}</text>
            </g>
          ))}
          {weeks.map((w, i) => {
            const x = PAD.left + i * band + (band - barW) / 2;
            const dim = hover === undefined || hover === i ? "" : " dim";
            // One bar per week, stacked by how much of a person the merges took; only the top part is rounded.
            const parts = LEVELS.map((level) => ({ ...level, value: w[level.key] })).filter((part) => part.value > 0);
            let below = 0;
            return (
              <g key={w.week}>
                {parts.map((part, n) => {
                  const top = y(below + part.value);
                  const h = Math.max(0, (part.value / max) * plotH - (n < parts.length - 1 ? 1 : 0));
                  below += part.value;
                  return n === parts.length - 1
                    ? <path key={part.key} className={`viz-bar ${part.cls}${dim}`} d={barPath(x, top, barW, h)} />
                    : <rect key={part.key} className={`viz-bar ${part.cls}${dim}`} x={x} y={top + 1} width={barW} height={h} />;
                })}
                <text className="viz-tick" x={PAD.left + i * band + band / 2} y={HEIGHT - 8} textAnchor="middle">
                  {(weeks.length - 1 - i) % labelStep(band) ? "" : weekLabel(w.week)}
                </text>
                {/* The hit target is the whole band, not just the bar. */}
                <rect x={PAD.left + i * band} y={PAD.top} width={band} height={plotH} fill="transparent" onMouseEnter={() => setHover(i)} />
              </g>
            );
          })}
        </svg>
      )}
      {hover !== undefined && weeks[hover] && (
        <Tooltip x={PAD.left + hover * band + band / 2} y={Math.max(PAD.top + 52, y(weeks[hover]!.merged) - 8)}>
          <strong>Week of {weekLabel(weeks[hover]!.week)}</strong>
          <span>{weeks[hover]!.merged} merged · {weeks[hover]!.opened} opened</span>
          {weeks[hover]!.merged > 0 && LEVELS.map((level) => (
            <span key={level.key}>
              <span className={`swatch ${level.cls}`} /> {level.name}: {weeks[hover]![level.key]}
            </span>
          ))}
        </Tooltip>
      )}
      <ul className="viz-legend">
        {LEVELS.map((level) => (
          <li key={level.key}><span className={`swatch ${level.cls}`} /> {level.name}</li>
        ))}
      </ul>
    </div>
  );
}

interface Series {
  name: string;
  /** For the label at the end of the line. */
  short: string;
  cls: string;
  values: Array<number | undefined>;
}

/** Two series in the same unit (hours) on one axis, with a legend, end labels and a crosshair. */
function LineChart({ labels, series, format }: { labels: string[]; series: Series[]; format: (v: number | undefined) => string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number>();
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== undefined));
  const ticks = niceTicks(Math.max(1, ...all));
  const max = ticks.at(-1)!;
  const right = 96;
  const plotW = Math.max(0, width - PAD.left - right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (labels.length === 1 ? plotW / 2 : (i / (labels.length - 1)) * plotW);
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const path = (values: Array<number | undefined>) =>
    values.reduce((d, v, i) => (v === undefined ? d : `${d}${d && values[i - 1] !== undefined ? "L" : "M"}${x(i)},${y(v)} `), "");
  const onMove = (event: React.MouseEvent<SVGRectElement>) => {
    const box = (event.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
    const i = Math.round(((event.clientX - box.left - PAD.left) / Math.max(1, plotW)) * (labels.length - 1));
    setHover(Math.min(labels.length - 1, Math.max(0, i)));
  };
  return (
    <div className="viz" ref={ref} onMouseLeave={() => setHover(undefined)}>
      <ul className="viz-legend">
        {series.map((s) => (
          <li key={s.name}>
            <span className={`swatch ${s.cls}`} />
            {s.name}
          </li>
        ))}
      </ul>
      {width > 0 && (
        <svg width={width} height={HEIGHT} role="img" aria-label={series.map((s) => s.name).join(" and ")}>
          {ticks.map((t) => (
            <g key={t}>
              <line className={t === 0 ? "viz-baseline" : "viz-grid"} x1={PAD.left} x2={PAD.left + plotW} y1={y(t)} y2={y(t)} />
              <text className="viz-tick" x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end">{t === 0 ? "0" : format(t)}</text>
            </g>
          ))}
          {labels.map((label, i) =>
            (labels.length - 1 - i) % labelStep(plotW / Math.max(1, labels.length - 1)) ? null : (
              <text key={label} className="viz-tick" x={x(i)} y={HEIGHT - 8} textAnchor="middle">{weekLabel(label)}</text>
            ),
          )}
          {hover !== undefined && <line className="viz-crosshair" x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + plotH} />}
          {series.map((s) => {
            const last = s.values.reduce<number | undefined>((found, v, i) => (v !== undefined ? i : found), undefined);
            return (
              <g key={s.name}>
                <path className={`viz-line ${s.cls}`} d={path(s.values)} />
                {/* A lone point between gaps would be invisible as a line. */}
                {s.values.map((v, i) =>
                  v !== undefined && s.values[i - 1] === undefined && s.values[i + 1] === undefined ? <circle key={i} className={`viz-dot ${s.cls}`} cx={x(i)} cy={y(v)} r={4} /> : null,
                )}
                {hover !== undefined && s.values[hover] !== undefined && <circle className={`viz-dot ${s.cls}`} cx={x(hover)} cy={y(s.values[hover]!)} r={4} />}
                {last !== undefined && (
                  <text className="viz-end-label" x={x(last) + 8} y={y(s.values[last]!)} dy="0.32em">{s.short} {format(s.values[last])}</text>
                )}
              </g>
            );
          })}
          <rect x={PAD.left} y={PAD.top} width={plotW} height={plotH} fill="transparent" onMouseMove={onMove} />
        </svg>
      )}
      {hover !== undefined && (
        <Tooltip x={x(hover)} y={PAD.top + 24}>
          <strong>Week of {weekLabel(labels[hover]!)}</strong>
          {series.map((s) => (
            <span key={s.name}>
              <span className={`swatch ${s.cls}`} /> {s.name}: {format(s.values[hover])}
            </span>
          ))}
        </Tooltip>
      )}
    </div>
  );
}

/** Where goal time went, as one tall segmented bar: parts with their share, and a legend. */
function SegmentBar({ parts }: { parts: Array<{ name: string; cls: string; value: number }> }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number>();
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  const gap = 2;
  const usable = Math.max(0, width - gap * (parts.length - 1));
  let at = 0;
  return (
    <div className="viz" ref={ref} onMouseLeave={() => setHover(undefined)}>
      <ul className="viz-legend">
        {parts.map((p) => (
          <li key={p.name}>
            <span className={`swatch ${p.cls}`} />
            {p.name}
          </li>
        ))}
      </ul>
      {width > 0 && total > 0 && (
        <svg width={width} height={28} role="img" aria-label={parts.map((p) => `${p.name} ${Math.round((p.value / total) * 100)}%`).join(", ")}>
          {parts.map((p, i) => {
            const w = (p.value / total) * usable;
            const x = at;
            at += w + gap;
            const share = Math.round((p.value / total) * 100);
            return w <= 0 ? null : (
              <g key={p.name} onMouseEnter={() => setHover(i)}>
                <rect className={`viz-seg ${p.cls}`} x={x} y={0} width={w} height={28} rx={4} />
                {w > 44 && <text className="viz-seg-label" x={x + 8} y={14} dy="0.32em">{share}%</text>}
              </g>
            );
          })}
        </svg>
      )}
      {total === 0 && <p className="muted hint">No time recorded in this period.</p>}
      {hover !== undefined && parts[hover] && total > 0 && (
        <Tooltip x={Math.min(width - 80, Math.max(80, width / 2))} y={0}>
          <strong>{parts[hover]!.name}</strong>
          <span>{hours(parts[hover]!.value)} · {Math.round((parts[hover]!.value / total) * 100)}% of goal time</span>
        </Tooltip>
      )}
    </div>
  );
}

/** How goals ended: one hue, sorted rows, every bar labelled with its count. */
function OutcomeBars({ rows }: { rows: Array<{ name: string; value: number }> }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="viz-hbars">
      {rows.map((r) => (
        <li key={r.name} title={`${r.name}: ${r.value}`}>
          <span className="viz-hbar-name">{r.name}</span>
          <span className="viz-hbar-track">
            {r.value > 0 && <span className="viz-hbar s1" style={{ width: `${(r.value / max) * 100}%` }} />}
          </span>
          <span className="viz-hbar-value">{r.value}</span>
        </li>
      ))}
    </ul>
  );
}

function Tile({ label, value, sub, title, wide }: { label: string; value: string; sub?: string; title?: string; wide?: boolean }) {
  return (
    <div className={wide ? "tile wide" : "tile"} title={title}>
      <span className="tile-label">{label}</span>
      <span className="tile-value">{value}</span>
      {sub && <span className="tile-sub">{sub}</span>}
    </div>
  );
}

function readPeriod(): number {
  try {
    const value = Number(localStorage.getItem("cf.metrics.weeks"));
    return (PERIODS as readonly number[]).includes(value) ? value : 8;
  } catch {
    return 8;
  }
}

export function Metrics() {
  const [weeks, setWeeks] = useState(readPeriod);
  const [data, setData] = useState<MetricsData>();
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    let current = true;
    const load = () => getMetrics(weeks).then((d) => current && (setData(d), setProblem(undefined)), (e: Error) => current && setProblem(e.message));
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [weeks]);

  const choose = (value: number) => {
    setWeeks(value);
    try {
      localStorage.setItem("cf.metrics.weeks", String(value));
    } catch {
      // Remembering the period is a convenience only.
    }
  };

  const k = data?.kpis;
  return (
    <section className="metrics" aria-label="Metrics">
      <div className="metrics-head">
        <div>
          <h2>Metrics</h2>
          <p className="muted">
            Is the factory getting faster, better and darker? Darker means fewer touches by a person per merged pull request.
          </p>
        </div>
        <div className="segmented" role="group" aria-label="Period">
          {PERIODS.map((p) => (
            <button key={p} className={p === weeks ? "on" : ""} aria-pressed={p === weeks} onClick={() => choose(p)}>
              {p} weeks
            </button>
          ))}
        </div>
      </div>
      {problem && <p className="banner" role="alert">{problem}</p>}
      {!data && !problem && <p className="muted">Loading…</p>}
      {data && k && (
        <>
          <div className="tiles">
            <Tile
              wide
              label="Autonomy"
              value={pct(data.autonomy.share)}
              sub={data.autonomy.share === undefined ? "no merges yet" : `${data.autonomy.alone} of ${k.merged} merged without you`}
              title="The share of merged goals that went from start to merged pull request without anyone writing to a session. Answering a question the factory asked counts as help; a reply, a pull request comment sent on, or a conversation counts as stepping in."
            />
            <Tile label="Merged pull requests" value={num(k.merged)} sub={`${data.outcomes.inReview} in review now`} />
            <Tile label="Goal to merged" value={hours(k.medianLeadHours)} sub="median" title="From creating the goal to its pull request being merged" />
            <Tile label="Waiting on review" value={hours(k.medianReviewHours)} sub="median, per merged pull request" />
            <Tile
              label="Follow-ups per merged PR"
              value={num(k.followUpsPerMerged, 2)}
              sub={k.firstPassShare === undefined ? "no merges yet" : `${pct(k.firstPassShare)} merged without one`}
              title="How often a person had to reply before a pull request was good enough. A dark factory drives this to zero."
            />
            <Tile label="Failed sessions" value={pct(k.failedSessionShare)} sub={`of ${data.sessions} session${data.sessions === 1 ? "" : "s"}`} />
            <Tile
              label="Tokens per goal"
              value={k.tokensPerGoal === undefined ? "–" : num(k.tokensPerGoal)}
              sub={k.cost !== undefined ? `${k.cost.toFixed(2)} cost reported` : `${num(k.refusalsPerSession, 2)} refusals per session`}
            />
          </div>

          <div className="charts">
            <figure className="chart">
              <figcaption>Merged pull requests per week, and how much of you they took</figcaption>
              <ColumnChart weeks={data.weekly} />
            </figure>
            <figure className="chart">
              <figcaption>Hours to the first pull request, and in review (median per week)</figcaption>
              <LineChart
                labels={data.weekly.map((w) => w.week)}
                format={hours}
                series={[
                  { name: "To pull request", short: "To PR", cls: "s1", values: data.weekly.map((w) => w.medianToPrHours) },
                  { name: "In review", short: "Review", cls: "s2", values: data.weekly.map((w) => w.medianReviewHours) },
                ]}
              />
            </figure>
            <figure className="chart">
              <figcaption>Where goal time went</figcaption>
              <SegmentBar
                parts={[
                  { name: "Agent working", cls: "s1", value: data.time.agentHours },
                  { name: "Waiting on review", cls: "s2", value: data.time.reviewHours },
                  { name: "Queued", cls: "s3", value: data.time.queuedHours },
                ]}
              />
              <p className="muted hint">
                Agent {hours(data.time.agentHours)} · review {hours(data.time.reviewHours)} · queued {hours(data.time.queuedHours)}
              </p>
            </figure>
            <figure className="chart">
              <figcaption>How goals ended</figcaption>
              <OutcomeBars
                rows={[
                  { name: "Merged", value: data.outcomes.merged },
                  { name: "In review", value: data.outcomes.inReview },
                  { name: "No changes", value: data.outcomes.noChanges },
                  { name: "Failed", value: data.outcomes.failed },
                  { name: "Abandoned", value: data.outcomes.abandoned },
                  { name: "Stopped", value: data.outcomes.stopped },
                  { name: "Running or queued", value: data.outcomes.active },
                ].sort((a, b) => b.value - a.value)}
              />
            </figure>
          </div>

          <div className="charts">
            <figure className="chart">
              <figcaption>Per repository</figcaption>
              {data.repos.length === 0 ? (
                <p className="muted hint">No goals in this period.</p>
              ) : (
                <table className="viz-table">
                  <thead>
                    <tr><th>Repository</th><th>Goals</th><th>Merged</th><th>Failed</th><th>Follow-ups</th><th>Goal to merged</th></tr>
                  </thead>
                  <tbody>
                    {data.repos.map((r) => (
                      <tr key={r.repoId}>
                        <td>{r.repoId}</td><td>{r.goals}</td><td>{r.merged}</td><td>{r.failed}</td><td>{r.followUps}</td><td>{hours(r.medianLeadHours)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </figure>
            <figure className="chart">
              <figcaption>Why sessions failed</figcaption>
              {data.failures.length === 0 ? (
                <p className="muted hint">No failed sessions in this period.</p>
              ) : (
                <OutcomeBars rows={data.failures.map((f) => ({ name: f.cause, value: f.count }))} />
              )}
            </figure>
          </div>

          <details className="viz-data">
            <summary>The weekly numbers as a table</summary>
            <table className="viz-table">
              <thead>
                <tr><th>Week of</th><th>Merged</th><th>Ran alone</th><th>You answered</th><th>You stepped in</th><th>Opened</th><th>To pull request (median)</th><th>In review (median)</th></tr>
              </thead>
              <tbody>
                {data.weekly.map((w) => (
                  <tr key={w.week}>
                    <td>{weekLabel(w.week)}</td><td>{w.merged}</td><td>{w.alone}</td><td>{w.assisted}</td><td>{w.steppedIn}</td><td>{w.opened}</td><td>{hours(w.medianToPrHours)}</td><td>{hours(w.medianReviewHours)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
          <p className="muted hint">
            From {new Date(data.from).toLocaleDateString()} · {data.followUps} follow-up{data.followUps === 1 ? "" : "s"} and {data.sessions} session{data.sessions === 1 ? "" : "s"} in the period. Ticket-based numbers (ready to merged, reverts) arrive with Phase 2's write-back.
          </p>
        </>
      )}
    </section>
  );
}
