import assert from "node:assert/strict";
import { test } from "node:test";
import { designAssignment, designChecks, designText, designWanted, readDesign, type ComponentDiagram, type Plan, type TaskKind } from "@cf/shared";

const kind = (change: Partial<TaskKind> = {}): TaskKind => ({ scope: "architecture", dependency: "none", contract: false, data: false, reason: "", by: "planner", ...change });
const files = (...list: string[]) => list.map((item) => ({ status: item[0]!, path: item.slice(2), test: item.includes("tests/") }));
const part = (name: string, change: "new" | "changed" | "removed" | "same") => ({ name, type: "component" as const, change, path: `src/${name}`, what: "" });
const diagram: ComponentDiagram = { parts: [part("Api", "changed"), part("Core", "same"), part("Mailer", "new")], links: [{ from: "Api", to: "Mailer", what: "", change: "new" }] };
const built = ["M src/Api/Program.cs", "A src/Mailer/Mailer.csproj", "A src/Mailer/Worker.cs", "A tests/Mailer.Tests/Mailer.Tests.csproj", "M README.md"];

test("design: a change that reaches past one component gets a design reviewer, with the accepted plan; others do not", () => {
  const plan: Plan = { state: "accepted", round: 1, summary: "Mail them.", steps: ["Add it"], files: [], questions: [], kind: kind(), diagram };
  const given = designAssignment(plan)!;
  assert.equal(given.why, "it changes the architecture");
  assert.match(given.plan, /Mail them[\s\S]*- Api to Mailer \(new\)/);
  assert.match(designWanted(kind({ scope: "multiple" }))!, /more than one component/);
  for (const other of [undefined, kind({ scope: "single", dependency: "breaking", contract: true })]) assert.equal(designWanted(other), undefined);
  assert.equal(designAssignment(undefined), undefined);
});

test("design checks: a change that is what the diagram shows has nothing to report", () => {
  assert.deepEqual(designChecks({ kind: kind(), diagram }, files(...built)), []);
});

test("design checks: each way the changed files and the diagram disagree is said", () => {
  const check = (...list: string[]) => designChecks({ kind: kind(), diagram }, files(...list));
  assert.deepEqual(check(...built, "M src/Core/Order.cs"), ["Core was to stay as it is, and 1 file in src/Core changed."]);
  assert.deepEqual(check("M src/Api/Program.cs"), ["Mailer was to be new, and nothing in src/Mailer changed."]);
  assert.deepEqual(check("M src/Api/Program.cs", "M src/Mailer/Worker.cs"), ["Mailer was to be new, and no file was added in src/Mailer."]);
  assert.deepEqual(check(...built, "A src/Cache/Cache.csproj"), ["A component was added that the diagram does not show as new: src/Cache/Cache.csproj."]);
  const gone = { ...diagram, parts: [part("Api", "changed"), part("Mailer", "removed")] };
  assert.deepEqual(designChecks({ kind: kind(), diagram: gone }, files("M src/Api/Program.cs", "M src/Mailer/Worker.cs")), ["Mailer was to be removed, and files in src/Mailer were changed instead."]);
  assert.deepEqual(designChecks({ kind: kind(), diagram: gone }, files("M src/Api/Program.cs", "D src/Mailer/Mailer.csproj")), []);
});

test("design checks: a kind that turns out too light is said: a component that came in, or a bump the code had to follow", () => {
  const single = { kind: kind({ scope: "single" }) };
  assert.deepEqual(designChecks(single, files("A src/Cache/Cache.csproj")), ["The plan did not call this an architecture change, and a component was added: src/Cache/Cache.csproj."]);
  assert.deepEqual(designChecks(single, files("A tests/Cache.Tests/Cache.Tests.csproj", "M src/Api/Api.csproj")), []);
  const bump = { kind: kind({ scope: "single", dependency: "bump" }) };
  assert.deepEqual(designChecks(bump, files("M src/Api/Api.csproj", "M Directory.Packages.props", "M CHANGELOG.md", "M tests/A.cs")), []);
  assert.deepEqual(designChecks(bump, files("M src/Api/Api.csproj", "M src/Api/Export.cs")), ["The plan called this a bump that leaves the code as it is, and 1 file of code changed: src/Api/Export.cs."]);
  assert.deepEqual(designChecks(undefined, files("A src/Cache/Cache.csproj")), []);
});

test("design: an answer is read whole or not at all", () => {
  const note = { about: "existing_flow", where: "src/A.cs", text: "Orders are\nread another way in src/B.cs." };
  assert.deepEqual(readDesign({ summary: "Fits.", notes: [note] }).design, { summary: "Fits.", notes: [{ ...note, text: "Orders are read another way in src/B.cs." }] });
  assert.equal(readDesign({ summary: "Fits.", notes: Array.from({ length: 12 }, () => note) }).design!.notes.length, 8);
  for (const bad of [undefined, { summary: "Fits." }, { notes: [] }, { summary: "Fits.", notes: [{ ...note, about: "taste" }] }, { summary: "Fits.", notes: [null] }]) assert.ok(readDesign(bad).problem);
});

test("design text: says it is advice, and tells no notes from no answer", () => {
  assert.match(designText({ summary: "Fits.", notes: [], checks: [] }), /does not change what the review came to[\s\S]*had no notes/);
  assert.match(designText({ notes: [], checks: ["Core changed."], problem: "it ran out of time" }), /- Core changed\.[\s\S]*No design review: it ran out of time\./);
});
