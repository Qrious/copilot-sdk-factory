import assert from "node:assert/strict";
import { test } from "node:test";
import { stepOf, summarize } from "../../../apps/web/src/steps.ts";

const tool = (text: string) => stepOf({ type: "tool.execution_start", text });

test("a tool call reads as what was done, not as a name and JSON", () => {
  assert.deepEqual(tool('view {"path":"src/export.ts"}'), { kind: "read", title: "Read", detail: "src/export.ts", bad: false });
  assert.deepEqual(tool('edit {"path":"src/export.ts","old_str":"a"}'), { kind: "edit", title: "Edited", detail: "src/export.ts", bad: false });
  assert.deepEqual(tool('create {"path":"tests/export.test.ts"}'), { kind: "edit", title: "Wrote", detail: "tests/export.test.ts", bad: false });
  assert.deepEqual(tool('bash {"command":"npm test"}'), { kind: "shell", title: "Ran", detail: "npm test", bad: false });
  assert.deepEqual(tool('grep {"pattern":"export","path":"src"}'), { kind: "search", title: "Searched", detail: "export in src", bad: false });
});

test("a tool nobody knows, or arguments that are not JSON, are shown as they came", () => {
  assert.deepEqual(tool('report_intent {"intent":"Reading the code"}'), { kind: "tool", title: "report intent", detail: "Reading the code", bad: false });
  assert.deepEqual(tool('bash {"command":"npm te'), { kind: "tool", title: "bash", detail: '{"command":"npm te', bad: false });
  assert.deepEqual(tool("think"), { kind: "tool", title: "think", detail: undefined, bad: false });
});

test("refusals, failures and the factory's own notes keep their meaning", () => {
  assert.deepEqual(stepOf({ type: "permission.deny", text: "shell: az account show" }), { kind: "refused", title: "Refused", detail: "shell: az account show", bad: true });
  assert.equal(stepOf({ type: "permission.allow", text: "write src/a.ts" }).kind, "allowed");
  assert.deepEqual(stepOf({ type: "runner.clone", text: "Cloned orders-api" }), { kind: "factory", title: "Cloned orders-api", bad: false });
  assert.equal(stepOf({ type: "runner.timeout", text: "Stopped after 45 minutes" }).bad, true);
  assert.equal(stepOf({ type: "probe.dns", text: "dns", data: { pass: false } }).bad, true);
});

test("a run of steps is one line of counts, or the factory's last note when no tool ran", () => {
  const steps = ['view {"path":"a"}', 'view {"path":"b"}', 'edit {"path":"a"}', 'bash {"command":"npm test"}'].map(tool);
  assert.equal(summarize([...steps, stepOf({ type: "permission.allow", text: "write a" })]), "Read 2 files, edited 1 file, ran 1 command");
  assert.equal(summarize([stepOf({ type: "runner.clone", text: "Cloned orders-api" }), stepOf({ type: "runner.push", text: "Pushed factory/x" })]), "Pushed factory/x");
  assert.equal(summarize([stepOf({ type: "permission.allow", text: "read a" })]), "1 step");
});

test("what a conversation leaves for the factory to learn from is a line each, not the diff or the answer as it came", () => {
  assert.deepEqual(stepOf({ type: "runner.fix", text: "+const a = 1;", data: { files: [{ path: "a.ts", added: 3, removed: 1 }], fileCount: 4, added: 30, removed: 12 } }),
    { kind: "factory", title: "Kept what was changed in this conversation: 4 files, +30 -12", bad: false });
  assert.deepEqual(stepOf({ type: "runner.retro", text: '```json\n{"category":"checks","wentWrong":"The lint step was not run."}\n```' }),
    { kind: "factory", title: "What this conversation says the factory was missing: its own checks passed, the pipeline failed", detail: "The lint step was not run.", bad: false });
  assert.equal(stepOf({ type: "runner.retro", text: "Not classified: no answer in 2 minutes" }).title, "This conversation was not read for what the factory was missing: no answer in 2 minutes");
  assert.match(stepOf({ type: "runner.retro", text: "I cannot say." }).title, /the answer could not be used/);
});
