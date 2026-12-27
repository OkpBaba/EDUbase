const assert = require("node:assert/strict");
const test = require("node:test");
const { DEFAULT_GRADING_SCALE, cleanGradingScale, gradeForScore } = require("../grading");

test("WAEC scale produces grade and suggested comment at percentage boundaries", () => {
  assert.deepEqual(gradeForScore(15, 20, DEFAULT_GRADING_SCALE), {
    percentage: 75,
    grade: "A1",
    suggested_comment: "Excellent",
  });
  assert.equal(gradeForScore(14.99, 20, DEFAULT_GRADING_SCALE).grade, "B2");
  assert.equal(gradeForScore(0, 20, DEFAULT_GRADING_SCALE).grade, "F9");
});

test("custom grading bands require a complete, unique scale starting at zero", () => {
  const custom = {
    mode: "custom",
    bands: [
      { minimum_percentage: 100, grade: "A", comment: "Outstanding" },
      { minimum_percentage: 50, grade: "C", comment: "Satisfactory" },
      { minimum_percentage: 0, grade: "F", comment: "Needs support" },
    ],
  };
  const cleaned = cleanGradingScale(custom);
  assert.equal(cleaned.value.mode, "custom");
  assert.equal(gradeForScore(12, 20, cleaned.value).grade, "C");
  assert.match(cleanGradingScale({ ...custom, bands: custom.bands.slice(0, 2) }).error, /lowest band/);
  assert.match(cleanGradingScale({ ...custom, bands: [custom.bands[0], custom.bands[1], { ...custom.bands[2], grade: "c" }] }).error, /unique grades/);
  assert.match(cleanGradingScale({ ...custom, bands: [{ ...custom.bands[0], minimum_percentage: "100" }, ...custom.bands.slice(1)] }).error, /whole-number/);
});
