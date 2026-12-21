import assert from "node:assert/strict";
import { test } from "node:test";
import { CHUNK, LIMIT, ShellOutput, TAIL } from "../../../apps/runner/src/shellOutput.ts";

const SECRET = "session-token-0123456789abcdef";
const text = (events: Array<{ type: string; text: string }>) => events.filter((e) => e.type === "tool.output").map((e) => e.text).join("");

test("shell output: a command's output goes out in pieces under its tool call, then a closing event", () => {
  const output = new ShellOutput([]);
  assert.deepEqual(output.start("c1", "bash", { command: "npm test" }), { toolCallId: "c1", toolName: "bash", shell: true });
  output.chunk("c1", "running 3 tests\n");
  output.chunk("c1", "ok 1\n");
  assert.deepEqual(output.flush(), [{ type: "tool.output", text: "running 3 tests\nok 1\n", data: { toolCallId: "c1" } }]);
  assert.deepEqual(output.flush(), [], "nothing new, nothing sent");
  output.chunk("c1", "ok 2\n");
  assert.deepEqual(output.complete("c1", { success: true, exitCode: 0, result: "the whole output again" }), [
    { type: "tool.output", text: "ok 2\n", data: { toolCallId: "c1" } },
    { type: "tool.execution_complete", text: "", data: { toolCallId: "c1", success: true, exitCode: 0 } },
  ]);
});

test("shell output: without live output, the result at the end is shown instead", () => {
  const output = new ShellOutput([]);
  output.start("c1", "bash", { command: "ls" });
  assert.deepEqual(output.flush(), []);
  const events = output.complete("c1", { success: false, exitCode: 2, result: "ls: no such file\n" });
  assert.equal(text(events), "ls: no such file\n");
  assert.deepEqual(events.at(-1)!.data, { toolCallId: "c1", success: false, exitCode: 2 });
});

test("shell output: a tool that is not a shell command sends nothing", () => {
  const output = new ShellOutput([]);
  assert.deepEqual(output.start("c1", "view", { path: "src/" }), { toolCallId: "c1", toolName: "view" });
  assert.deepEqual(output.complete("c1", { success: true, result: "file contents" }), []);
});

test("shell output: the session's secrets are taken out, also when printed across two pieces", () => {
  const output = new ShellOutput([SECRET, ""]);
  output.start("c1", "bash", { command: "env" });
  output.chunk("c1", `A=1\nTOKEN=${SECRET}\nB=2\nAUTH=${SECRET.slice(0, 12)}`);
  const first = output.flush();
  output.chunk("c1", `${SECRET.slice(12)}\nC=3\n`);
  const all = text(first) + text(output.flush()) + text(output.complete("c1", { success: true }));
  assert.equal(all, "A=1\nTOKEN=[secret]\nB=2\nAUTH=[secret]\nC=3\n");
});

test("shell output: a long output goes out in events of a bounded size", () => {
  const output = new ShellOutput([]);
  output.start("c1", "bash", { command: "cat big" });
  output.chunk("c1", "x".repeat(CHUNK * 2 + 10));
  assert.deepEqual(output.flush().map((e) => e.text.length), [CHUNK, CHUNK, 10]);
});

test("shell output: past the limit only the end of the output is kept", () => {
  const output = new ShellOutput([]);
  output.start("c1", "bash", { command: "yes" });
  output.chunk("c1", "a".repeat(LIMIT));
  assert.equal(text(output.flush()).length, LIMIT);
  output.chunk("c1", "b".repeat(TAIL * 3));
  assert.deepEqual(output.flush(), [], "nothing more is sent while it runs");
  output.chunk("c1", "error: the build failed\n");
  const events = output.complete("c1", { success: false, exitCode: 1 });
  const note = text(events);
  assert.match(note, /^\n\[\d+ characters left out; the end of the output follows\]\n/);
  assert.ok(note.endsWith("error: the build failed\n"), "the end, where the failure is, is there");
  assert.ok(note.length <= CHUNK + 200);
  assert.equal(events.at(-1)!.type, "tool.execution_complete");
});

test("shell output: two commands at once keep their own output", () => {
  const output = new ShellOutput([]);
  output.start("c1", "bash", { command: "a" });
  output.start("c2", "bash", { command: "b" });
  output.chunk("c2", "from b\n");
  output.chunk("c1", "from a\n");
  assert.deepEqual(output.flush().map((e) => [e.data.toolCallId, e.text]), [["c1", "from a\n"], ["c2", "from b\n"]]);
});
