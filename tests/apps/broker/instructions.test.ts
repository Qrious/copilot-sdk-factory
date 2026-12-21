import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadInstructions, withSaved } from "../../../apps/broker/src/instructions.ts";

test("instructions: _all.md, then the repository's own file; nothing when neither exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-instr-"));
  assert.deepEqual(loadInstructions(dir, "orders-api"), { files: [] });
  assert.deepEqual(loadInstructions(join(dir, "missing"), "orders-api"), { files: [] });
  writeFileSync(join(dir, "_all.md"), "For everyone.\n");
  writeFileSync(join(dir, "orders-api.md"), "  Start from linux.  \n");
  writeFileSync(join(dir, "portal-web.md"), "Not for orders-api.\n");
  writeFileSync(join(dir, "empty.md"), "");
  assert.deepEqual(loadInstructions(dir, "orders-api"), { text: "For everyone.\n\nStart from linux.", files: ["_all.md", "orders-api.md"] });
  assert.deepEqual(loadInstructions(dir, "other"), { text: "For everyone.", files: ["_all.md"] });
});

test("instructions: saved ones come after the files, one line each", () => {
  assert.deepEqual(withSaved({ files: [] }, []), { files: [] });
  assert.deepEqual(withSaved({ text: "From the file.", files: ["_all.md"] }, [{ text: "Rule one" }, { text: "Rule\ntwo" }]), {
    text: "From the file.\n\nInstructions saved from earlier corrections in this repository:\n- Rule one\n- Rule two",
    files: ["_all.md", "saved on the board (2)"],
  });
});
