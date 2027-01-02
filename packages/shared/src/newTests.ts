/**
 * A large new set of tests for a dependency bump: whether it is worth writing
 * is a person's choice, made with the plan and before anything is built. The
 * planner only says what it would be; the choice is made on the board and
 * given to the author and the reviewer by the control side. All pure.
 */
import type { Plan } from "./plan.ts";

/** The set of tests a planner says is missing, and what a person chose. */
export interface NewTests {
  /** What the tests would cover, and how. */
  what: string;
  /** Roughly how much that is. */
  size: string;
  /** What nobody would know to work after the bump without them. */
  without: string;
  /** A person's choice: write them or not. Absent while nobody chose. */
  wanted?: boolean;
}

/** The shape a planner is asked to give it in. */
export const NEW_TESTS_SHAPE = {
  what: "for a dependency bump that would need a large new set of tests, and left out otherwise: what they would cover, and how",
  size: "roughly how much, such as: 10 tests and a stand-in for the server, about 400 lines",
  without: "what is not shown to work after the bump when they are not written",
};

const text = (value: unknown, max: number) => (typeof value === "string" ? value.split(/\s+/).join(" ").trim().slice(0, max) : "");

/** Reads the set from a planner's answer; undefined when it names none. A choice is never read from it: that is a person's. */
export function readNewTests(value: unknown): NewTests | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { what, size, without } = value as Record<string, unknown>;
  const described = text(what, 1000);
  return described ? { what: described, size: text(size, 200), without: text(without, 500) } : undefined;
}

/** The set a person still has to choose about; undefined when there is none or the choice is made. */
export function newTestsOpen(plan: Pick<Plan, "newTests"> | undefined): NewTests | undefined {
  return plan?.newTests && plan.newTests.wanted === undefined ? plan.newTests : undefined;
}

/** What a person chose not to have written, for the sessions that build, fix and review. */
export function waivedTests(plan: Pick<Plan, "newTests"> | undefined): string | undefined {
  return plan?.newTests?.wanted === false ? plan.newTests.what : undefined;
}

/** The plan with a person's choice in it. Chosen tests become its first step, since they have to hold on the old version first. */
export function chooseNewTests<T extends Pick<Plan, "newTests" | "steps">>(plan: T, wanted: boolean): T {
  if (!plan.newTests) return plan;
  const step = `Before the version moves, write the new tests a person chose to have, and see them pass on the old version: ${plan.newTests.what}`;
  return { ...plan, newTests: { ...plan.newTests, wanted }, steps: wanted ? [step, ...plan.steps] : plan.steps };
}

/** The set as it stands in a plan's text. */
export function newTestsText(set: NewTests): string {
  const size = set.size ? ` (${set.size})` : "";
  if (set.wanted === true) return `New tests: a person chose to have them written${size}.`;
  if (set.wanted === false) return `New tests: a person chose to do without these: ${set.what}`;
  return `A large new set of tests, for you to choose${size}: ${set.what}${set.without ? `\n\nNot shown without them: ${set.without}` : ""}`;
}

/** What a session that changes the code is told when a person chose to do without. */
export function waivedSection(waived: string): string[] {
  return [
    "", "# Tests a person decided against", "",
    "Before this task was built, a person was asked whether to write this new set of tests, and chose to do without it:", "",
    `> ${waived}`, "",
    "Do not write it, nor a smaller version of it. Build the change, run the tests that are there, and name in your summary what is not shown to work. When you have to change code of this repository to follow the new version, cover what that changes with a small test. A later message of the person that asks for the tests goes before this.",
  ];
}
