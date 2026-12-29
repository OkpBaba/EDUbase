const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanScorePatch } = require("../results");

const ratio = { ca1: 20, ca2: 20, exam: 60 };

test("a CA page changes only its own score", () => {
  assert.deepEqual(cleanScorePatch({ student_id: 1, ca1: "12.5" }, ratio), { value: { ca1: 12.5 } });
  assert.deepEqual(cleanScorePatch({ student_id: 1, ca2: 0 }, ratio), { value: { ca2: 0 } });
});

test("a blank or null score clears that score and nothing else", () => {
  assert.deepEqual(cleanScorePatch({ student_id: 1, ca1: "" }, ratio), { value: { ca1: null } });
  assert.deepEqual(cleanScorePatch({ student_id: 1, exam: null }, ratio), { value: { exam: null } });
});

test("the exam page can save the exam with a comment", () => {
  assert.deepEqual(cleanScorePatch({ student_id: 1, exam: "55", comment: "  Good work  " }, ratio), {
    value: { exam: 55, comment: "Good work" },
  });
  assert.deepEqual(cleanScorePatch({ student_id: 1, comment: "" }, ratio), { value: { comment: "" } });
});

test("a row with nothing to change is skipped", () => {
  assert.deepEqual(cleanScorePatch({ student_id: 1 }, ratio), { value: null });
});

test("scores above the school's maximum and malformed numbers are refused", () => {
  assert.equal(cleanScorePatch({ ca1: "21" }, ratio).error, "CA1 cannot be more than 20");
  assert.ok(cleanScorePatch({ exam: "1.234" }, ratio).error);
  assert.ok(cleanScorePatch({ ca2: "-1" }, ratio).error);
  assert.ok(cleanScorePatch({ exam: "abc" }, ratio).error);
});

test("long comments are refused", () => {
  assert.ok(cleanScorePatch({ comment: "x".repeat(161) }, ratio).error);
});
