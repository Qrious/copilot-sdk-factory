import assert from "node:assert/strict";
import { test } from "node:test";
import { diagramNotes, diagramText, planText, readDiagram, readPlan, type ComponentDiagram } from "@cf/shared";

const part = (name: string, change = "same", path = "", type = path ? "component" : "outside") => ({ name, type, change, path, what: `${name} does its work` });
const link = (from: string, to: string, change = "new") => ({ from, to, what: "a message", change });
const good = { parts: [part("Api", "changed", "./src/Api/"), part("Queue", "new"), part("Mailer", "new", "src/Mailer")], links: [link("Api", "Queue"), link("Mailer", "Queue")] };

test("diagram: a good one is read, with its folders written one way", () => {
  const { diagram, problem } = readDiagram(good);
  assert.equal(problem, undefined);
  assert.deepEqual(diagram!.parts.map((p) => p.path), ["src/Api", "", "src/Mailer"]);
  assert.equal(diagram!.links.length, 2);
});

test("diagram: one that contradicts itself, says too much or shows no change is refused, and says why", () => {
  const problems: Array<[unknown, RegExp]> = [
    [undefined, /gave none/],
    [{ parts: "Api" }, /must be lists/],
    [{ ...good, parts: [null] }, /no name/],
    [{ ...good, parts: [...good.parts, part("Api")] }, /"Api" is in it twice/],
    [{ ...good, parts: [{ ...part("Api"), type: "class" }] }, /neither a component/],
    [{ ...good, parts: [{ ...part("Api"), change: "better" }] }, /whether "Api" is new/],
    [{ ...good, parts: [part("Api", "new")] }, /at least two/],
    [{ ...good, links: [link("Api", "Topic")] }, /names "Topic"/],
    [{ ...good, links: [link("Api", "Api")] }, /linked to itself/],
    [{ ...good, links: [link("Api", "Queue", "maybe")] }, /the link from "Api" to "Queue"/],
    [{ parts: [part("Api"), part("Queue")], links: [link("Api", "Queue", "same")] }, /nothing in it changes/],
    [{ ...good, parts: Array.from({ length: 13 }, (_, i) => part(`P${i}`)) }, /13 parts, and 12/],
    [{ ...good, links: Array.from({ length: 21 }, () => link("Api", "Queue")) }, /21 links, and 20/],
  ];
  for (const [value, why] of problems) {
    const read = readDiagram(value);
    assert.equal(read.diagram, undefined);
    assert.match(read.problem!, why);
  }
});

test("diagram: where it and the plan's files disagree is said, and nothing when they agree", () => {
  const diagram = readDiagram(good).diagram!;
  assert.deepEqual(diagramNotes(diagram, ["src/Api/Program.cs", "src/Mailer/Worker.cs", "README.md"]), []);
  const wrong: ComponentDiagram = { ...diagram, parts: [...diagram.parts, { ...diagram.parts[0]!, name: "Core", change: "same", path: "src/Core" }] };
  assert.deepEqual(diagramNotes(wrong, ["src/Api/Program.cs", "src/Core/Order.cs", "src/MailerTests/A.cs"]), [
    "Mailer is drawn as new, but the plan names no file in src/Mailer.",
    "Core is linked to nothing.",
    "Core is drawn as unchanged, but the plan changes 1 file in src/Core.",
  ]);
  // A file counts for the innermost component that holds it.
  const nested: ComponentDiagram = { parts: [{ ...diagram.parts[0]!, change: "same", path: "src" }, { ...diagram.parts[2]!, path: "src/Mailer" }], links: [{ from: "Api", to: "Mailer", what: "", change: "new" }] };
  assert.deepEqual(diagramNotes(nested, ["src/Mailer/Worker.cs"]), []);
});

test("plan: an architecture change carries its diagram into the plan's text; without a usable one the plan stands and says why", () => {
  const plan = { ready: true, summary: "Mail.", steps: ["Add it"], files: [], questions: [], kind: { scope: "architecture", dependency: "none", contract: false, data: false, reason: "" } };
  const drawn = readPlan(JSON.stringify({ ...plan, diagram: good })).plan!;
  assert.equal(drawn.diagramProblem, undefined);
  assert.ok(planText(drawn).includes(diagramText(drawn.diagram!)));
  assert.match(planText(drawn), /- Api to Queue \(new\): a message/);
  const without = readPlan(JSON.stringify(plan)).plan!;
  assert.deepEqual([without.ready, without.diagram, without.diagramProblem], [true, undefined, "the planner gave none"]);
  assert.equal(readPlan(JSON.stringify({ ...plan, kind: { ...plan.kind, scope: "single" } })).plan!.diagramProblem, undefined);
  assert.equal(readPlan(JSON.stringify({ ...plan, ready: false, questions: ["Which queue?"] })).plan!.diagramProblem, undefined);
});
