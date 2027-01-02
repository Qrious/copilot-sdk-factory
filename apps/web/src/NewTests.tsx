import { newTestsOpen } from "@cf/shared/newTests";
import type { Plan } from "@cf/shared/plan";

/** The large new set of tests a bump's plan asks about, for a person to choose. */
export function NewTestsAsk({ plan }: { plan: Plan }) {
  const set = newTestsOpen(plan);
  if (!set) return null;
  return (
    <>
      <span><strong>Write a large new set of tests?</strong>{set.size ? ` ${set.size[0]!.toUpperCase()}${set.size.slice(1)}.` : ""}</span>
      <span>{set.what}</span>
      {set.without && <span className="muted">Not shown without them: {set.without}</span>}
    </>
  );
}

/** The buttons that build a waiting plan: one, or two where the plan asks about new tests. */
export function BuildButtons({ plan, disabled, onBuild }: { plan?: Plan; disabled: boolean; onBuild: (newTests?: boolean) => void }) {
  if (newTestsOpen(plan)) {
    return (
      <>
        <button type="button" disabled={disabled} onClick={() => onBuild(false)}>Build without new tests</button>
        <button type="button" disabled={disabled} onClick={() => onBuild(true)}>Build with new tests</button>
      </>
    );
  }
  return <button type="button" className={plan?.state === "ready" ? "primary" : undefined} disabled={disabled} onClick={() => onBuild()}>{plan?.state === "ready" ? "Build it" : "Build it anyway"}</button>;
}
