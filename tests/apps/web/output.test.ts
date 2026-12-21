import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEvent } from "@cf/shared";
import { plainOutput, toolOutputs } from "../../../apps/web/src/output.ts";

let seq = 0;
const event = (type: string, text: string, data?: Record<string, unknown>): SessionEvent => ({ goalId: "g1", seq: ++seq, at: "2026-01-05T10:00:00.000Z", type, text, ...(data ? { data } : {}) });

test("output: a command's pieces are joined under its tool call, and its end is recorded", () => {
  const outputs = toolOutputs([
    event("tool.execution_start", `bash {"command":"npm test"}`, { toolCallId: "c1", toolName: "bash", shell: true }),
    event("tool.output", "ok 1\n", { toolCallId: "c1" }),
    event("tool.execution_start", `view {"path":"src/"}`, { toolCallId: "c2", toolName: "view" }),
    event("tool.output", "ok 2\n", { toolCallId: "c1" }),
    event("tool.execution_complete", "", { toolCallId: "c1", success: false, exitCode: 1 }),
    event("tool.execution_complete", "", { toolCallId: "c2", success: true }),
  ]);
  assert.deepEqual([...outputs], [["c1", { text: "ok 1\nok 2\n", done: true, success: false, exitCode: 1 }]]);
});

test("output: a command that is still running has what it printed so far", () => {
  const outputs = toolOutputs([
    event("tool.execution_start", `bash {"command":"dotnet build"}`, { toolCallId: "c1", toolName: "bash", shell: true }),
    event("tool.output", "Restoring", { toolCallId: "c1" }),
  ]);
  assert.deepEqual(outputs.get("c1"), { text: "Restoring", done: false });
});

test("output: events from before commands had output are left alone", () => {
  assert.equal(toolOutputs([event("tool.execution_start", `bash {"command":"ls"}`), event("permission.allow", "shell: ls")]).size, 0);
});

test("output: colour codes go, and a redrawn progress line shows its last state", () => {
  assert.equal(plainOutput("\u001b[32m✔\u001b[0m passed\r\n"), "✔ passed\n");
  assert.equal(plainOutput("10%\r50%\r100%\ndone\n"), "100%\ndone\n");
  assert.equal(plainOutput("\u001b]0;title\u0007plain"), "plain");
});
