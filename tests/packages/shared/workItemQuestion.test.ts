import assert from "node:assert/strict";
import { test } from "node:test";
import { ownComment, writeBackComment } from "../../../packages/shared/src/intake.ts";
import { QUESTION_LIMIT, questionComment, questionDraft } from "../../../packages/shared/src/workItemQuestion.ts";

test("work item question: what is written is the person's text between the factory's own two lines, cut to size", () => {
  const comment = questionComment("  Which time zone do the windows show in?\n- Are these the criteria?  ");
  assert.deepEqual(comment.split("\n"), [
    "The factory checked this item before building it. This is still open:", "",
    "Which time zone do the windows show in?", "- Are these the criteria?", "",
    "Answer in a comment here, or change the description or the acceptance criteria. The item is read again from the factory's board.",
  ]);
  assert.ok(questionComment("x".repeat(5000)).length < QUESTION_LIMIT + 300);
});

test("work item question: the box starts from the open questions and the criteria the check proposed", () => {
  assert.equal(questionDraft({ questions: ["Which time zone?", "Who may see it?"] }), "- Which time zone?\n- Who may see it?");
  assert.equal(
    questionDraft({ questions: ["Which time zone?"], criteria: ["The window shows in the customer's time zone"] }),
    "- Which time zone?\n\nAre these the acceptance criteria?\n- The window shows in the customer's time zone",
  );
  assert.equal(questionDraft({ questions: [], criteria: [] }), "");
  assert.ok(questionDraft({ questions: Array.from({ length: 8 }, () => "q".repeat(500)) }).length <= QUESTION_LIMIT);
});

test("work item question: what the factory wrote on a work item itself is not read back as an answer", () => {
  assert.equal(ownComment(questionComment("Which time zone?")), true);
  assert.equal(ownComment(writeBackComment("started")), true);
  assert.equal(ownComment(writeBackComment("prOpen", "https://dev.azure.com/contoso/_git/orders-api/pullrequest/7")), true);
  assert.equal(ownComment(writeBackComment("merged")), true);
  assert.equal(ownComment("The customer's own time zone. The factory can go on."), false);
});
