import { diagramNotes, type PartChange } from "@cf/shared/diagram";
import type { Plan } from "@cf/shared/plan";
import { BOX, LANE, layout, type PlacedLink } from "./diagram.ts";

const CHANGE: Record<PartChange, string> = { new: "New", changed: "Changed", removed: "Removed", same: "Unchanged" };

function Arrow({ link, x }: { link: PlacedLink; x: number }) {
  // Straight down from box to box, or out of the box's side, along its lane, and back in.
  const path = link.lane === undefined ? `M${x} ${link.y1} V${link.y2 - 7}` : `M0 ${link.y1} H${x - 6} Q${x} ${link.y1} ${x} ${link.y1 + Math.sign(link.y2 - link.y1) * 6} V${link.y2 - Math.sign(link.y2 - link.y1) * 6} Q${x} ${link.y2} ${x - 6} ${link.y2} H7`;
  const tip = link.lane === undefined ? `M${x - 5} ${link.y2 - 8} L${x} ${link.y2} L${x + 5} ${link.y2 - 8} Z` : `M8 ${link.y2 - 5} L0 ${link.y2} L8 ${link.y2 + 5} Z`;
  return (
    <g className={`diagram-link ${link.change}`}>
      <path className="line" d={path} />
      <path className="tip" d={tip} />
    </g>
  );
}

/** The arrows with their numbers, which go on top: an arrow may cross another's line, and never its number. */
function Arrows({ links, at }: { links: PlacedLink[]; at: (link: PlacedLink) => number }) {
  return (
    <>
      {links.map((link) => <Arrow key={link.number} link={link} x={at(link)} />)}
      {links.map((link) => (
        <g key={link.number} className={`diagram-link ${link.change}`}>
          <circle cx={at(link)} cy={(link.y1 + link.y2) / 2} r="9" />
          <text x={at(link)} y={(link.y1 + link.y2) / 2 + 4}>{link.number}</text>
        </g>
      ))}
    </>
  );
}

/** The components of an architecture change, drawn from the plan's data, with where the drawing and the plan do not agree. */
export function PlanDiagram({ plan }: { plan: Plan }) {
  if (!plan.diagram) {
    if (plan.kind?.scope !== "architecture" || plan.state === "unclear") return null;
    return <span className="warn-text">No component diagram{plan.diagramProblem ? `: ${plan.diagramProblem}` : " was made"}. Reply to have the task looked at again and one drawn.</span>;
  }
  const { parts, links, lanes, height } = layout(plan.diagram);
  const side = lanes * LANE + 12;
  const notes = diagramNotes(plan.diagram, plan.files);
  return (
    <figure className="diagram">
      <figcaption><strong>The components after this change.</strong> Check this before you accept the plan.</figcaption>
      <div className="diagram-canvas" style={{ height, paddingRight: lanes > 0 ? side : 0 }} aria-hidden="true">
        {parts.map((part) => (
          <div key={part.name} className={`diagram-part ${part.type} ${part.change}`} style={{ top: part.y, height: BOX, right: lanes > 0 ? side : 0 }}>
            <strong title={part.name}>{part.name}</strong>
            <span className="diagram-mark">{CHANGE[part.change]}{part.type === "outside" ? " · outside" : ""}</span>
            <span className="diagram-what">{part.what}</span>
          </div>
        ))}
        <svg className="diagram-down" width="40" height={height}><Arrows links={links.filter((link) => link.lane === undefined)} at={() => 20} /></svg>
        {lanes > 0 && <svg className="diagram-side" width={side} height={height}><Arrows links={links.filter((link) => link.lane !== undefined)} at={(link) => link.lane! * LANE + 20} /></svg>}
      </div>
      <ol className="diagram-links">
        {links.map((link) => <li key={link.number}><strong>{link.from} to {link.to}</strong> <span className="muted">({CHANGE[link.change].toLowerCase()})</span>{link.what && <>: {link.what}</>}</li>)}
      </ol>
      {notes.length > 0
        ? <div className="diagram-notes"><strong>The diagram and the plan do not agree</strong><ul className="plan-list">{notes.map((note) => <li key={note}>{note}</li>)}</ul></div>
        : <span className="muted">The diagram agrees with the files the plan names. Whether it is right is yours to check.</span>}
    </figure>
  );
}
