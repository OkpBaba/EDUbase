// Score ratios, score entry and comment suggestions for class-and-subject results.
const RATIO_FIELDS = ["ca1", "ca2", "exam"];
const DEFAULT_SCORE_RATIO = { ca1: 20, ca2: 20, exam: 60 };

// The school sets the maximum for each component. The three must add up to 100, so the total is out of 100.
function cleanScoreRatio(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Score ratio needs CA1, CA2 and exam" };
  if (Object.keys(input).some((key) => !RATIO_FIELDS.includes(key))) return { error: "Score ratio only has CA1, CA2 and exam" };
  const value = {};
  for (const field of RATIO_FIELDS) {
    const number = Number(input[field]);
    if (!Number.isInteger(number) || number < 1 || number > 100) {
      return { error: "Each score ratio must be a whole number from 1 to 100" };
    }
    value[field] = number;
  }
  if (value.ca1 + value.ca2 + value.exam !== 100) return { error: "CA1, CA2 and exam must add up to exactly 100" };
  return { value };
}

function publicScoreRatio(stored) {
  const cleaned = cleanScoreRatio(stored);
  return cleaned.value || DEFAULT_SCORE_RATIO;
}

function cleanComment(text) {
  const value = typeof text === "string" ? text.trim() : "";
  if (value.length > 160) return { error: "Comments can be at most 160 characters" };
  return { value };
}

// Returns { value: { ca1, ca2, exam, comment } }, { value: null } for a row left blank, or { error }.
function cleanScoreEntry(row, ratio) {
  const fields = RATIO_FIELDS.map((field) => row[field]);
  const filled = fields.filter((item) => item !== undefined && item !== null && String(item).trim() !== "");
  const comment = cleanComment(row.comment);
  if (comment.error) return comment;
  if (filled.length === 0) return { value: null };
  if (filled.length !== RATIO_FIELDS.length) return { error: "Enter CA1, CA2 and exam together, or leave the row blank" };
  const value = { comment: comment.value };
  for (const field of RATIO_FIELDS) {
    const number = Number(row[field]);
    if (!Number.isFinite(number) || number < 0 || Math.abs(Math.round(number * 100) - number * 100) > 1e-6) {
      return { error: "Scores must be numbers with up to two decimal places" };
    }
    if (number > ratio[field]) return { error: `${field.toUpperCase()} cannot be more than ${ratio[field]}` };
    value[field] = number;
  }
  return { value };
}

// A row changes only the fields it carries: a field sent as null or blank is cleared, and a field left out is kept.
// Returns { value: { ca1?, ca2?, exam?, comment? } }, { value: null } for a row with nothing to change, or { error }.
function cleanScorePatch(row, ratio) {
  const patch = {};
  for (const field of RATIO_FIELDS) {
    if (!(field in row)) continue;
    const raw = row[field];
    if (raw === null || (typeof raw === "string" && raw.trim() === "")) {
      patch[field] = null;
      continue;
    }
    const number = Number(raw);
    if (!Number.isFinite(number) || number < 0 || Math.abs(Math.round(number * 100) - number * 100) > 1e-6) {
      return { error: "Scores must be numbers with up to two decimal places" };
    }
    if (number > ratio[field]) return { error: `${field.toUpperCase()} cannot be more than ${ratio[field]}` };
    patch[field] = number;
  }
  if (!("comment" in row) && Object.keys(patch).length === 0) return { value: null };
  if ("comment" in row) {
    const comment = cleanComment(row.comment);
    if (comment.error) return comment;
    patch.comment = comment.value;
  }
  return { value: patch };
}

function totalOf(scores) {
  return Math.round((scores.ca1 + scores.ca2 + scores.exam) * 100) / 100;
}

// The suggested comment is the one with the highest minimum percentage the total reaches.
// Comments without a minimum apply to any total, but a matching minimum is preferred.
function suggestComment(comments, percentage) {
  const matching = comments
    .filter((item) => item.min_percentage !== null && item.min_percentage !== undefined && percentage >= item.min_percentage)
    .sort((a, b) => b.min_percentage - a.min_percentage);
  if (matching.length) return matching[0].comment_text;
  const general = comments.find((item) => item.min_percentage === null || item.min_percentage === undefined);
  return general ? general.comment_text : null;
}

module.exports = {
  RATIO_FIELDS, DEFAULT_SCORE_RATIO, cleanScoreRatio, publicScoreRatio, cleanComment,
  cleanScoreEntry, cleanScorePatch, totalOf, suggestComment,
};
