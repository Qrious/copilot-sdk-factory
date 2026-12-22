import assert from "node:assert/strict";
import { test } from "node:test";
import { draftText, readApproved, readDraft, requestTitle } from "../../../packages/shared/src/draft.ts";

const item = {
  title: "Export the orders list as CSV",
  description: "Sales managers want the orders they see as a file for a spreadsheet.",
  acceptanceCriteria: ["A download holds the rows the filter shows", "Amounts have a decimal point"],
  outOfScope: ["Excel files"],
};
const fenced = (value: unknown) => `Here is the draft.\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

test("draft: a session's answer is read as an item and the questions it leaves open", () => {
  const read = readDraft(fenced({ ...item, questions: ["Which separator?", "  "], extra: "ignored" }));
  assert.deepEqual(read, { item, questions: ["Which separator?"] });
  assert.deepEqual(readDraft(fenced(item)).questions, []);
});

test("draft: an answer that is no item says why, and keeps the questions it did ask", () => {
  assert.match(readDraft(undefined).problem!, /gave no answer/);
  assert.match(readDraft("I looked at it.").problem!, /no JSON block/);
  assert.match(readDraft(fenced({ ...item, title: "x" })).problem!, /title must be 3 to 120 characters/);
  assert.match(readDraft(fenced({ ...item, description: "Too short" })).problem!, /description must be 20 to/);
  assert.match(readDraft(fenced({ ...item, acceptanceCriteria: "one" })).problem!, /must be lists of text/);
  const none = readDraft(fenced({ ...item, acceptanceCriteria: [], questions: ["What is done?"] }));
  assert.match(none.problem!, /at least one acceptance criterion/);
  assert.deepEqual([none.item, none.questions], [undefined, ["What is done?"]]);
});

test("draft: what a person approved is checked the same way, and nothing else of the request is taken", () => {
  assert.deepEqual(readApproved({ ...item, title: "  Export   orders ", acceptanceCriteria: [" one\nline ", ""], workItemId: 7, project: "Elsewhere" }).item, { ...item, title: "Export orders", acceptanceCriteria: ["one line"] });
  assert.match(readApproved(undefined).problem!, /Send the item/);
  assert.match(readApproved({ ...item, acceptanceCriteria: [] }).problem!, /^The item needs at least one acceptance criterion/);
  assert.equal(readApproved({ ...item, acceptanceCriteria: Array.from({ length: 40 }, (_, i) => `criterion ${i}`) }).item!.acceptanceCriteria.length, 20, "a long list is cut, not refused");
});

test("draft: as text, and a title from the request until there is a drafted one", () => {
  assert.equal(draftText(item, ["Which separator?"]), [
    "Export the orders list as CSV", "", item.description, "", "Acceptance criteria:", "- A download holds the rows the filter shows", "- Amounts have a decimal point", "", "Out of scope:", "- Excel files", "", "Open questions:", "- Which separator?",
  ].join("\n"));
  assert.equal(requestTitle("Subject: Export of orders\n\nHi, could you"), "Export of orders");
  assert.equal(requestTitle("\n\nHi\nCould we get the orders list as a file?"), "Could we get the orders list as a file?");
  assert.equal(requestTitle(`${"long ".repeat(40)}`).length, 80);
  assert.equal(requestTitle("\n"), "Request");
});
