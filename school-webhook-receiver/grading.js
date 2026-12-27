const WAEC_BANDS = [
  { minimum_percentage: 75, grade: "A1", comment: "Excellent" },
  { minimum_percentage: 70, grade: "B2", comment: "Very good" },
  { minimum_percentage: 65, grade: "B3", comment: "Good" },
  { minimum_percentage: 60, grade: "C4", comment: "Credit" },
  { minimum_percentage: 55, grade: "C5", comment: "Credit" },
  { minimum_percentage: 50, grade: "C6", comment: "Credit" },
  { minimum_percentage: 45, grade: "D7", comment: "Pass" },
  { minimum_percentage: 40, grade: "E8", comment: "Pass" },
  { minimum_percentage: 0, grade: "F9", comment: "Needs improvement" },
];

const DEFAULT_GRADING_SCALE = { mode: "waec", bands: WAEC_BANDS };

function cleanGradingScale(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Invalid grading scale" };
  if (input.mode === "waec" && Object.keys(input).every((key) => key === "mode" || key === "bands")) {
    return { value: DEFAULT_GRADING_SCALE };
  }
  if (input.mode !== "custom" || Object.keys(input).some((key) => key !== "mode" && key !== "bands")) {
    return { error: "Choose WAEC or custom grading" };
  }
  if (!Array.isArray(input.bands) || input.bands.length < 2 || input.bands.length > 15) {
    return { error: "Custom grading needs between 2 and 15 grade bands" };
  }

  const bands = [];
  const grades = new Set();
  for (const band of input.bands) {
    if (!band || typeof band !== "object" || Array.isArray(band) ||
      Object.keys(band).some((key) => !["minimum_percentage", "grade", "comment"].includes(key))) {
      return { error: "Each band needs a minimum percentage, grade, and comment" };
    }
    const minimum = band.minimum_percentage;
    const grade = typeof band.grade === "string" ? band.grade.trim() : "";
    const comment = typeof band.comment === "string" ? band.comment.trim() : "";
    if (typeof minimum !== "number" || !Number.isInteger(minimum) || minimum < 0 || minimum > 100 ||
      !grade || grade.length > 12 || !comment || comment.length > 160 || grades.has(grade.toLowerCase())) {
      return { error: "Check that grade bands have unique grades, whole-number percentages from 0 to 100, and short comments" };
    }
    grades.add(grade.toLowerCase());
    bands.push({ minimum_percentage: minimum, grade, comment });
  }

  bands.sort((left, right) => right.minimum_percentage - left.minimum_percentage);
  if (bands[bands.length - 1].minimum_percentage !== 0 ||
    bands.some((band, index) => index > 0 && band.minimum_percentage === bands[index - 1].minimum_percentage)) {
    return { error: "Custom grading bands must be unique and the lowest band must start at 0%" };
  }
  return { value: { mode: "custom", bands } };
}

function publicGradingScale(stored) {
  const cleaned = cleanGradingScale(stored);
  return cleaned.value || DEFAULT_GRADING_SCALE;
}

function gradeForScore(score, maxScore, scale) {
  const percentage = Number(score) / Number(maxScore) * 100;
  const bands = publicGradingScale(scale).bands;
  const band = bands.find((item) => percentage >= item.minimum_percentage) || bands[bands.length - 1];
  return {
    percentage: Math.round(percentage * 100) / 100,
    grade: band.grade,
    suggested_comment: band.comment,
  };
}

module.exports = { WAEC_BANDS, DEFAULT_GRADING_SCALE, cleanGradingScale, publicGradingScale, gradeForScore };
