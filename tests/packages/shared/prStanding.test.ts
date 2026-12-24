import assert from "node:assert/strict";
import { test } from "node:test";
import { prTurn, readStanding, sameStanding, standingText, type PrStanding } from "@cf/shared";

const standing = (over: Partial<PrStanding> = {}): PrStanding => ({ draft: false, reviewers: 2, approved: 0, changesAsked: 0, requiredOpen: 0, ...over });

test("a pull request's turn: a draft is the person's, a published one waits on its reviewers", () => {
  assert.equal(prTurn({}), "draft", "nothing read yet: the factory opens drafts");
  assert.equal(prTurn({ pullRequest: standing({ draft: true }) }), "draft");
  assert.equal(prTurn({ pullRequest: standing() }), "reviewers");
  assert.equal(prTurn({ pullRequest: standing({ reviewers: 0 }) }), "reviewers", "published with nobody on it yet still waits on others");
});

test("a pull request's turn: a vote against brings it back, and so does an approval with no required reviewer left", () => {
  assert.equal(prTurn({ pullRequest: standing({ changesAsked: 1, approved: 1 }) }), "changes", "one reviewer asking for changes outweighs an approval");
  assert.equal(prTurn({ pullRequest: standing({ approved: 1 }) }), "approved");
  assert.equal(prTurn({ pullRequest: standing({ approved: 1, requiredOpen: 1 }) }), "reviewers", "a required reviewer has not approved yet");
});

test("a pull request's turn: one the factory only reviews is not judged", () => {
  assert.equal(prTurn({ reviewOnly: true, pullRequest: standing() }), "draft");
});

test("a pull request's standing in words", () => {
  assert.equal(standingText({}), "Draft pull request open");
  assert.equal(standingText({ pullRequest: standing({ approved: 1, requiredOpen: 1 }) }), "With reviewers, 1 of 2 approved");
  assert.equal(standingText({ pullRequest: standing({ reviewers: 0 }) }), "With reviewers, no reviewer on it yet");
  assert.equal(standingText({ pullRequest: standing({ changesAsked: 1 }) }), "A reviewer asks for changes");
  assert.equal(standingText({ pullRequest: standing({ changesAsked: 2 }) }), "2 reviewers ask for changes");
  assert.equal(standingText({ pullRequest: standing({ approved: 2 }) }), "Approved by reviewers, 2 of 2 approved");
});

test("a standing is read only when every part of it is there, and compared by its parts", () => {
  assert.deepEqual(readStanding({ draft: false, reviewers: 2, approved: 1, changesAsked: 0, requiredOpen: 1, names: ["Ada"] }), standing({ approved: 1, requiredOpen: 1 }), "nothing else is kept");
  assert.equal(readStanding({ draft: "no", reviewers: 2, approved: 1, changesAsked: 0, requiredOpen: 1 }), undefined);
  assert.equal(readStanding({ draft: false, reviewers: -1, approved: 0, changesAsked: 0, requiredOpen: 0 }), undefined);
  assert.equal(readStanding(undefined), undefined);
  assert.equal(sameStanding(standing(), standing()), true);
  assert.equal(sameStanding(standing(), standing({ approved: 1 })), false);
  assert.equal(sameStanding(undefined, standing()), false);
});
