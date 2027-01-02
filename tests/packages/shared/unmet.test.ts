import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAnswers } from "../../../packages/shared/src/review.ts";
import { decideUnmet, parseUnmet, readUnmet, unmetQuestion, unmetSection } from "../../../packages/shared/src/unmet.ts";

const block = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const criteria = ["Every order is in the export", "The export never takes longer than before"];

test("unmet: what the author could not meet is read from its summary, which a person then reads without the block", () => {
  const read = parseUnmet(`Did the export.\n\n${block({ unmet: [{ criterion: 2, reason: "It takes  a second\nlonger." }] })}`, 2);
  assert.deepEqual(read, { summary: "Did the export.", unmet: [{ criterion: 2, reason: "It takes a second longer." }] });
  const other = `Did it.\n\n${block({ rows: 3 })}`;
  assert.deepEqual(parseUnmet(other, 2), { summary: other, unmet: [] }, "another JSON block is the author's own text");
});

test("unmet: in an answer to a review it shares a block with the findings' answers, or has its own", () => {
  const open = [{ id: "r1-1", class: "concern", text: "slow", round: 1, answers: [] }];
  const answers = [{ id: "r1-1", kind: "disagree", reason: "it cannot be faster" }];
  const unmet = [{ criterion: 1, reason: "why" }];
  for (const summary of [`Done.\n\n${block({ answers, unmet })}`, `Done.\n\n${block({ answers })}\n\n${block({ unmet })}`]) {
    const short = parseUnmet(summary, 2);
    assert.deepEqual(short.unmet, unmet);
    const answered = parseAnswers(short.summary, open, 1);
    assert.equal(answered.answers.get("r1-1")?.kind, "disagree");
    assert.equal(answered.summary, "Done.");
  }
});

test("unmet: an entry needs a criterion that is there and a reason, and counts once", () => {
  assert.deepEqual(readUnmet([{ criterion: 2, reason: "b" }, { criterion: 1, reason: "a" }, { criterion: 1, reason: "again" }, { criterion: 3, reason: "none such" }, { criterion: 0, reason: "x" }, { criterion: "1", reason: "x" }, { criterion: 2 }, null], 2), [{ criterion: 1, reason: "a" }, { criterion: 2, reason: "b" }]);
  assert.deepEqual(readUnmet("no", 2), []);
  assert.deepEqual(readUnmet([{ criterion: 1, reason: "a" }], 0), [], "a goal without criteria has none to miss");
});

test("unmet: a decision stands with its criterion, and a later one takes its place", () => {
  const unmet = [{ criterion: 2, reason: "a second longer" }];
  assert.match(unmetQuestion(criteria, unmet), /2\. The export never takes longer than before\n\n {3}Why: a second longer/);
  const accepted = decideUnmet(criteria, unmet);
  assert.deepEqual(accepted, [criteria[0], "The export never takes longer than before [A person decided: accepted as it is. Not met: a second longer]"]);
  const again = decideUnmet(accepted, unmet, "Two seconds\nis fine.");
  assert.equal(again[1], "The export never takes longer than before [A person decided: Two seconds is fine.]");
  assert.ok(!unmetQuestion(accepted, unmet).includes("A person decided"), "the question shows the criterion as it was asked for");
});

test("unmet: the author is told only when there are criteria to hold the change to", () => {
  assert.deepEqual(unmetSection([]), []);
  const told = unmetSection(criteria).join("\n");
  assert.match(told, /1\. Every order is in the export\n2\. The export never/);
  assert.match(told, /"unmet":\[\{"criterion":1/);
  assert.match(unmetSection(criteria, true).join("\n"), /same JSON block as your answers/);
});
