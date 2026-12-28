// Which classes and subjects a teacher may work on, and the skills records they keep.
const TRAITS = {
  psychomotor: ["Handwriting", "Fluency", "Games", "Sports", "Handling tools", "Drawing and painting", "Musical skills"],
  affective: ["Neatness", "Honesty", "Politeness", "Cooperation", "Attentiveness", "Leadership", "Self-control"],
  physical_health: ["Physical fitness", "Games participation", "Personal hygiene", "Health habits"],
  punctuality: ["Punctuality"],
  spirituality: ["Spiritual life", "Moral values", "Religious knowledge"],
};

async function loadAssignments(pool, schoolId, staffId) {
  const { rows } = await pool.query(
    `SELECT ta.id, ta.class_id, c.name AS class_name, c.level AS class_level, ta.subject_id, sub.name AS subject_name
     FROM teaching_assignments ta
     JOIN classes c ON c.id = ta.class_id AND c.school_id = ta.school_id
     LEFT JOIN subjects sub ON sub.id = ta.subject_id AND sub.school_id = ta.school_id
     WHERE ta.school_id = $1 AND ta.staff_id = $2
     ORDER BY c.level, c.name, sub.name NULLS FIRST`,
    [schoolId, staffId]
  );
  return rows;
}

function summarise(rows) {
  const formClasses = new Set();
  const pairs = new Set();
  for (const r of rows) {
    if (r.subject_id === null) formClasses.add(String(r.class_id));
    else pairs.add(`${r.class_id}:${r.subject_id}`);
  }
  return {
    formClasses,
    pairs,
    classIds: new Set([...rows.map((r) => String(r.class_id))]),
    canTeach(classId, subjectId) {
      return formClasses.has(String(classId)) || pairs.has(`${classId}:${subjectId}`);
    },
    isFormTeacher(classId) {
      return formClasses.has(String(classId));
    },
  };
}

// Owners and admins are unrestricted (returns null); teachers get their assignment summary.
async function scopeFor(pool, req) {
  if (!req.actor || req.actor.role !== "teacher") return null;
  const rows = await loadAssignments(pool, req.schoolId, req.actor.staffId);
  return summarise(rows);
}

module.exports = { TRAITS, loadAssignments, summarise, scopeFor };
