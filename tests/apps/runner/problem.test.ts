import assert from "node:assert/strict";
import { test } from "node:test";
import { explain } from "../../../apps/runner/src/problem.ts";

test("a Copilot token GitHub does not know is said as that, with what to run and what Copilot reported", () => {
  const said = explain("Request session.create failed with message: Authentication failed: Failed to validate SDK token (401): GitHub returned: Bad credentials");
  assert.match(said, /^GitHub refused the factory's token for Copilot/);
  assert.match(said, /bootstrap\/deploy\.sh --credential copilot/);
  assert.match(said, /\(Copilot said: Request session\.create failed.*Bad credentials\)$/);
});

test("what Copilot reported is kept short", () => {
  const said = explain(`Authentication failed: Failed to validate SDK token (401): ${"x".repeat(2000)}`);
  assert.ok(said.length < 700, String(said.length));
});

test("any other failure is passed on as it came", () => {
  for (const message of ["git push was refused: the branch is protected", "Request session.create failed with message: model not available", "the session ran out of time (401 seconds)"]) {
    assert.equal(explain(message), message);
  }
});
