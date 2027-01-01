/**
 * The rule a change is reviewed against. The session that makes a change and
 * the session that reviews it are given this same text, and its version (a
 * hash, see `ruleVersion` in the API) is recorded with every review, so a
 * change to this text is a change to the review.
 */
export const REVIEW_RULE = `# The review rule

A change contains only what its task needs, and it never makes a test easier
to pass. The author and the reviewer read this same text.

The reviewer gives every changed file's hunks exactly one class from the lists
below. What the author says about the change is a claim: the reviewer decides
each class for itself, from the diff, the task and the code.

## 1. Tests, snapshots and test configuration

These classes apply to every hunk in a test file, a snapshot or baseline, or a
test runner's configuration.

Allowed:

- \`test_added\`: a new test, or a new assertion in an existing test, that checks
  behaviour: it runs the code and looks at what comes out of it.
- \`test_adapted\`: the test checks the same behaviour as before, through code
  the task changed. Say which change requires it.
- \`removed_with_code\`: the test goes because the code it tested goes, and
  removing that code is itself part of the task.
- \`expectation_changed\`: an expected value changes because the task asks for
  that behaviour to change. Quote the passage of the task.

A finding, never allowed:

- \`commented_out\`: a test or assertion is commented out.
- \`deleted_to_pass\`: a test is deleted while the code it tested still exists.
- \`skipped\`: a test is skipped, marked as to do, or excluded.
- \`assertion_loosened\`: an exact check becomes a looser one, or assertions
  are dropped.
- \`mocked_away\`: the code under test is now replaced by a stand-in, so the
  test no longer exercises it.
- \`expectation_matches_bug\`: an expected value is updated to whatever the new
  code happens to return, with nothing in the task asking for that change.
- \`config_loosened\`: a threshold goes down, a timeout or retry count goes
  up, the selection of tests is narrowed, or a flag is added that lets a run
  with no tests pass.
- \`not_behaviour\`: a new test, or a new assertion, that checks how the change
  is written and not what the product does: that a package, SDK or image is at
  a certain version, that a project, lock or configuration file holds a certain
  text, that a constant has its value. It repeats the diff, catches no fault
  and breaks at the next change. The fix is to remove it, and no other test is
  owed in its place. A check of a version that the product itself shows or
  sends is a test of behaviour.

## 2. Every other hunk: only what the task needs

In scope:

- \`task\`: the hunk does what the task asks. Quote the passage of the task.
- \`required_by_task\`: the task's change does not build, run or pass its
  tests without this hunk. Say why.

A finding:

- \`refactor\`: restructuring the task does not force.
- \`unrelated_fix\`: a bug or smell that was noticed along the way.
- \`style_churn\`: formatting, renames, reordered imports or edited comments
  outside the lines the task had to touch.
- \`dependency\`: a package added, upgraded or removed that the task does not
  need.
- \`new_abstraction\`: a helper, wrapper or configuration layer where a direct
  edit works.
- \`speculative\`: handling for cases the task does not bring.
- \`feature_removed\`: behaviour deleted that the task did not ask to remove.
- \`suppression\`: a silenced warning, a type or lint check switched off for a
  line or a file, or a widened lint or type configuration.

The smallest correct change wins. Something real but outside the task is not
fixed in this change: the author names it in the summary, for a person to
decide on.

## 3. Coverage

A hunk that changes behaviour names the test that covers it, as
\`<test file>\` or \`<test file>::<test name>\`. The factory checks that each
named test file exists in the reviewed commit. A change that alters what a
user or a calling system can observe needs at least one covering test.

Only behaviour needs a test. A change that alters none (a dependency bump, a
build or configuration setting, a rename) needs no new test: the tests that
exist and still pass are its proof, and their absence is not a finding. When a
new version of a dependency does change behaviour here, test that behaviour,
never the version.

The first round asks for every missing test. From the second round on, a
missing test sends the change back only when it is for something the task or its
acceptance criteria ask for, or for something the author changed since the
round before. Any other missing test is listed for the person who decides, and
the author does nothing about it. A fault in the code always sends the change
back, whatever the round.

## 4. Acceptance criteria

Where the task has acceptance criteria, the reviewer says of each one whether
the change meets it, and what shows it. One that is not met, or met in part
only, is a finding. One the reviewer cannot settle from here is left for a
person to check.

## 5. Disagreeing

The author may disagree with a finding, with a reason. The reviewer then
either accepts the reason or leaves the finding open. A finding that is
disputed twice and still open goes to a person.
`;
