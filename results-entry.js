// Subject score entry, attendance, term reports and admin score setup (ratios, comment bank, enrolment).
// Uses helpers from script.js: profileFetch, escapeHtml, academicData, myAssignments, classLabel.
(() => {
  const $ = (id) => document.getElementById(id);

  let ratio = { ca1: 20, ca2: 20, exam: 60 };
  let comments = [];
  let scale = null;
  let setupLoaded = false;

  // ---- shared helpers ----

  function fillSelect(select, rows, labelFor, placeholder, preferred) {
    const previous = preferred !== undefined ? String(preferred) : select.value;
    select.replaceChildren(new Option(placeholder, ""));
    for (const row of rows) select.add(new Option(labelFor(row), String(row.id)));
    select.value = [...select.options].some((option) => option.value === previous) ? previous : "";
  }

  const termLabel = (item) => `${item.session_name} — ${item.term}`;
  const pupilLabel = (item) => `${item.admission_number} — ${item.first_name} ${item.last_name}`;

  function currentTermId() {
    const current = academicData.sessions.find((item) => item.is_current) || academicData.sessions[0];
    return current ? String(current.id) : "";
  }

  // Teachers see only the classes they handle; owners and admins see every class.
  function classesForEntry() {
    if (myAssignments.unrestricted) return academicData.classes;
    const ids = new Set(myAssignments.assignments.map((a) => String(a.class_id)));
    return academicData.classes.filter((c) => ids.has(String(c.id)));
  }

  function formClassIds() {
    if (myAssignments.unrestricted) return null;
    return new Set(myAssignments.assignments.filter((a) => a.subject_id === null).map((a) => String(a.class_id)));
  }

  // A form teacher gets every subject of the class; a subject teacher gets only their subjects in it.
  function subjectsFor(classId) {
    if (myAssignments.unrestricted) return academicData.subjects;
    const mine = myAssignments.assignments.filter((a) => String(a.class_id) === String(classId));
    if (mine.some((a) => a.subject_id === null)) return academicData.subjects;
    const ids = new Set(mine.map((a) => String(a.subject_id)));
    return academicData.subjects.filter((subject) => ids.has(String(subject.id)));
  }

  // Mirrors the server: the comment bank first, then the grade band's comment.
  function suggestedComment(total) {
    const matching = comments
      .filter((item) => item.min_percentage !== null && item.min_percentage !== undefined && total >= item.min_percentage)
      .sort((a, b) => b.min_percentage - a.min_percentage);
    if (matching.length) return matching[0].comment_text;
    const general = comments.find((item) => item.min_percentage === null || item.min_percentage === undefined);
    if (general) return general.comment_text;
    const bands = scale?.bands || [];
    const band = bands.find((item) => total >= item.minimum_percentage);
    return band ? band.comment : "";
  }

  function gradeFor(total) {
    const bands = scale?.bands || [];
    const band = bands.find((item) => total >= item.minimum_percentage);
    return band ? band.grade : "—";
  }

  const round2 = (n) => Math.round(n * 100) / 100;

  // ---- subject score entry: CA1, CA2 and the exam each on their own page, then the class broadsheet ----

  const entry = {
    session: $("entrySession"), cls: $("entryClass"), subject: $("entrySubject"), head: $("scoreEntryHead"), body: $("scoreEntryBody"),
    form: $("scoreEntryForm"), save: $("saveScoreEntry"), message: $("scoreEntryMessage"), ratio: $("entryRatioText"),
    nav: $("scoreSubnav"), broadsheet: $("broadsheetWrap"), broadsheetHead: $("broadsheetHead"), broadsheetBody: $("broadsheetBody"),
    broadsheetMessage: $("broadsheetMessage"),
  };
  const SCORE_PAGES = {
    ca1: { label: "CA1", save: "Save CA1 scores" },
    ca2: { label: "CA2", save: "Save CA2 scores" },
    exam: { label: "Exam", save: "Save exam scores and comments" },
  };
  let entryRoster = [];
  let scorePage = "ca1";

  function refreshEntrySelects() {
    fillSelect(entry.session, academicData.sessions, termLabel, "Select term", entry.session.value || currentTermId());
    fillSelect(entry.cls, classesForEntry(), classLabel, "Select class");
    fillSelect(entry.subject, subjectsFor(entry.cls.value), (item) => `${item.name} (${item.code})`, "Select subject");
  }

  function entryReady() {
    return entry.session.value && entry.cls.value && entry.subject.value;
  }

  const rosterRow = (tr) => entryRoster.find((item) => String(item.student_id) === tr.dataset.student) || {};
  const pageColumns = () => (scorePage === "exam" ? 5 : 2);

  // Shows a score page and its heading. The broadsheet is read-only and replaces the form.
  function setScorePage(page) {
    scorePage = page;
    entry.nav.querySelectorAll("[data-score-page]").forEach((button) => {
      const selected = button.dataset.scorePage === page;
      button.classList.toggle("active", selected);
      if (selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    const onBroadsheet = page === "broadsheet";
    entry.form.classList.toggle("hidden", onBroadsheet);
    entry.broadsheet.classList.toggle("hidden", !onBroadsheet);
    entry.message.textContent = "";
    if (onBroadsheet) return loadBroadsheet();
    renderEntryRows();
  }

  function renderEntryRows() {
    const config = SCORE_PAGES[scorePage];
    entry.save.textContent = config.save;
    if (scorePage === "exam") {
      entry.head.innerHTML = `<tr><th>Pupil</th><th>Exam (max ${escapeHtml(ratio.exam)})</th><th>Total</th><th>Grade</th><th>Comment</th></tr>`;
    } else {
      entry.head.innerHTML = `<tr><th>Pupil</th><th>${config.label} (max ${escapeHtml(ratio[scorePage])})</th></tr>`;
    }
    if (!entryReady()) {
      entry.body.innerHTML = `<tr><td colspan="${pageColumns()}" class="muted">Choose a term, class and subject to load pupils.</td></tr>`;
      return;
    }
    if (!entryRoster.length) {
      entry.body.innerHTML = `<tr><td colspan="${pageColumns()}" class="muted">No pupils are enrolled in this subject for this term. The admin sets this in Subject enrolment.</td></tr>`;
      return;
    }
    entry.body.innerHTML = entryRoster.map((row) => {
      const name = `${row.first_name} ${row.last_name} (${row.admission_number})`;
      const value = (field) => (row[field] === null || row[field] === undefined ? "" : row[field]);
      if (scorePage !== "exam") {
        return `<tr data-student="${escapeHtml(row.student_id)}">
          <td>${escapeHtml(name)}</td>
          <td><input type="number" name="${scorePage}" min="0" max="${escapeHtml(ratio[scorePage])}" step="0.01" value="${escapeHtml(value(scorePage))}" aria-label="${config.label} for ${escapeHtml(name)}" /></td>
        </tr>`;
      }
      const saved = row.comment || "";
      return `<tr data-student="${escapeHtml(row.student_id)}" data-saved="${saved ? "1" : ""}">
        <td>${escapeHtml(name)}</td>
        <td><input type="number" name="exam" min="0" max="${escapeHtml(ratio.exam)}" step="0.01" value="${escapeHtml(value("exam"))}" aria-label="Exam for ${escapeHtml(name)}" /></td>
        <td data-total>${row.total === null || row.total === undefined ? "—" : escapeHtml(row.total)}</td>
        <td data-grade>${escapeHtml(row.grade || "—")}</td>
        <td>
          <select data-comment-pick aria-label="Choose a comment for ${escapeHtml(name)}">
            <option value="">Choose a comment</option>
            ${comments.map((item) => `<option value="${escapeHtml(item.comment_text)}">${escapeHtml(item.comment_text)}</option>`).join("")}
          </select>
          <textarea name="comment" rows="2" maxlength="160" aria-label="Comment for ${escapeHtml(name)}">${escapeHtml(saved)}</textarea>
        </td>
      </tr>`;
    }).join("");
    if (scorePage === "exam") entry.body.querySelectorAll("tr[data-student]").forEach(recalcRow);
  }

  // Shows the total and grade on the exam page as the exam is typed. CA1 and CA2 come from the saved results.
  function recalcRow(tr) {
    const row = rosterRow(tr);
    const exam = tr.querySelector('input[name="exam"]').value;
    const values = [row.ca1, row.ca2, exam];
    const complete = values.every((value) => value !== "" && value !== null && value !== undefined && Number.isFinite(Number(value)));
    const totalCell = tr.querySelector("[data-total]");
    const gradeCell = tr.querySelector("[data-grade]");
    if (!complete) {
      totalCell.textContent = "—";
      gradeCell.textContent = "—";
      return;
    }
    const total = round2(values.reduce((sum, value) => sum + Number(value), 0));
    totalCell.textContent = String(total);
    gradeCell.textContent = gradeFor(total);
    const textarea = tr.querySelector("textarea");
    if (!tr.dataset.saved) {
      textarea.value = suggestedComment(total);
    }
  }

  async function loadEntryRoster() {
    entry.message.textContent = "";
    if (!entryReady()) {
      entryRoster = [];
      entry.ratio.textContent = "";
      renderEntryRows();
      return;
    }
    const query = new URLSearchParams({ session_id: entry.session.value, class_id: entry.cls.value, subject_id: entry.subject.value });
    try {
      const data = await profileFetch(`/api/dashboard/subject-results?${query}`);
      ratio = data.score_ratio;
      comments = data.comments || [];
      scale = data.grading_scale;
      entryRoster = data.students;
      entry.ratio.textContent = `Maximum marks: CA1 ${ratio.ca1}, CA2 ${ratio.ca2}, Exam ${ratio.exam}. The total is out of 100.`;
      if (scorePage !== "broadsheet") renderEntryRows();
    } catch (err) {
      entryRoster = [];
      entry.body.innerHTML = `<tr><td colspan="${pageColumns()}" class="muted">Pupils could not be loaded.</td></tr>`;
      entry.message.textContent = `Could not load pupils: ${err.message}`;
    }
  }

  // The class broadsheet: every pupil with each subject's total and grade for the term.
  async function loadBroadsheet() {
    entry.broadsheetMessage.textContent = "";
    if (!entry.session.value || !entry.cls.value) {
      entry.broadsheetHead.innerHTML = "";
      entry.broadsheetBody.innerHTML = `<tr><td class="muted">Choose a term and class to see the broadsheet.</td></tr>`;
      return;
    }
    try {
      const query = new URLSearchParams({ session_id: entry.session.value, class_id: entry.cls.value });
      const data = await profileFetch(`/api/dashboard/class-broadsheet?${query}`);
      if (!data.subjects.length) {
        entry.broadsheetHead.innerHTML = "";
        entry.broadsheetBody.innerHTML = `<tr><td class="muted">No subjects are enrolled in this class for this term.</td></tr>`;
        return;
      }
      entry.broadsheetHead.innerHTML = `<tr><th>Pupil</th>${data.subjects.map((subject) => `<th>${escapeHtml(subject.name)}</th>`).join("")}<th>Average</th></tr>`;
      if (!data.students.length) {
        entry.broadsheetBody.innerHTML = `<tr><td colspan="${data.subjects.length + 2}" class="muted">No pupils are in this class.</td></tr>`;
        return;
      }
      entry.broadsheetBody.innerHTML = data.students.map((student) => {
        const cells = data.subjects.map((subject) => {
          const score = student.scores[String(subject.id)];
          if (!score || score.total === null) return `<td class="muted">—</td>`;
          return `<td>${escapeHtml(score.total)} <span class="muted">${escapeHtml(score.grade || "")}</span></td>`;
        });
        const totals = data.subjects.map((subject) => student.scores[String(subject.id)]?.total).filter((total) => total !== null && total !== undefined);
        const average = totals.length ? round2(totals.reduce((sum, total) => sum + Number(total), 0) / totals.length) : "—";
        return `<tr><td>${escapeHtml(`${student.first_name} ${student.last_name} (${student.admission_number})`)}</td>${cells.join("")}<td>${escapeHtml(average)}</td></tr>`;
      }).join("");
    } catch (err) {
      entry.broadsheetBody.innerHTML = `<tr><td class="muted">The broadsheet could not be loaded.</td></tr>`;
      entry.broadsheetMessage.textContent = `Could not load the broadsheet: ${err.message}`;
    }
  }

  entry.session.addEventListener("change", () => { loadEntryRoster(); if (scorePage === "broadsheet") loadBroadsheet(); });
  entry.cls.addEventListener("change", () => {
    fillSelect(entry.subject, subjectsFor(entry.cls.value), (item) => `${item.name} (${item.code})`, "Select subject");
    loadEntryRoster();
    if (scorePage === "broadsheet") loadBroadsheet();
  });
  entry.subject.addEventListener("change", loadEntryRoster);
  entry.nav.querySelectorAll("[data-score-page]").forEach((button) => {
    button.addEventListener("click", () => setScorePage(button.dataset.scorePage));
  });

  entry.body.addEventListener("input", (event) => {
    if (scorePage !== "exam") return;
    const tr = event.target.closest("tr[data-student]");
    if (!tr) return;
    if (event.target.tagName === "TEXTAREA") {
      tr.dataset.saved = event.target.value.trim() ? "1" : "";
      return;
    }
    recalcRow(tr);
  });
  entry.body.addEventListener("change", (event) => {
    if (!event.target.matches("select[data-comment-pick]")) return;
    const tr = event.target.closest("tr[data-student]");
    if (!event.target.value) return;
    tr.querySelector("textarea").value = event.target.value;
    tr.dataset.saved = "1";
  });

  // Saves only the page on screen. A blank box clears that pupil's score for the page.
  entry.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!entryReady()) {
      entry.message.textContent = "Choose a term, class and subject first.";
      return;
    }
    const rows = [...entry.body.querySelectorAll("tr[data-student]")].map((tr) => {
      const input = tr.querySelector(`input[name="${scorePage}"]`);
      const row = { student_id: Number(tr.dataset.student), [scorePage]: input.value.trim() === "" ? null : input.value };
      if (scorePage === "exam") row.comment = tr.querySelector("textarea").value;
      return row;
    });
    if (!rows.length) {
      entry.message.textContent = "No pupils to save.";
      return;
    }
    try {
      const data = await profileFetch("/api/dashboard/subject-results", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: Number(entry.session.value),
          class_id: Number(entry.cls.value),
          subject_id: Number(entry.subject.value),
          rows,
        }),
      });
      await loadEntryRoster();
      entry.message.textContent = `Saved ${data.saved.length} ${SCORE_PAGES[scorePage].label} result(s).${scorePage === "exam" ? " Totals and grades are updated." : ""}`;
    } catch (err) {
      entry.message.textContent = `Could not save: ${err.message}`;
    }
  });


  // ---- attendance (form teachers and admins) ----

  const att = { session: $("attendanceSession"), cls: $("attendanceClass"), body: $("attendanceBody"), form: $("attendanceForm"), message: $("attendanceMessage") };

  function refreshAttendanceSelects() {
    fillSelect(att.session, academicData.sessions, termLabel, "Select term", att.session.value || currentTermId());
    const formIds = formClassIds();
    const classes = formIds ? academicData.classes.filter((c) => formIds.has(String(c.id))) : academicData.classes;
    fillSelect(att.cls, classes, classLabel, classes.length ? "Select class" : "No class assigned as class teacher");
  }

  async function loadAttendance() {
    att.message.textContent = "";
    if (!att.session.value || !att.cls.value) {
      att.body.innerHTML = `<tr><td colspan="3" class="muted">Choose a class and term to load pupils.</td></tr>`;
      return;
    }
    try {
      const data = await profileFetch(`/api/dashboard/attendance?session_id=${encodeURIComponent(att.session.value)}&class_id=${encodeURIComponent(att.cls.value)}`);
      att.body.innerHTML = data.students.length
        ? data.students.map((row) => `<tr data-student="${escapeHtml(row.student_id)}">
            <td>${escapeHtml(`${row.first_name} ${row.last_name} (${row.admission_number})`)}</td>
            <td><input type="number" name="times_school_opened" min="0" max="1000" step="1" value="${escapeHtml(row.times_school_opened ?? "")}" aria-label="Times school opened for ${escapeHtml(row.first_name)} ${escapeHtml(row.last_name)}" /></td>
            <td><input type="number" name="times_present" min="0" max="1000" step="1" value="${escapeHtml(row.times_present ?? "")}" aria-label="Times present for ${escapeHtml(row.first_name)} ${escapeHtml(row.last_name)}" /></td>
          </tr>`).join("")
        : `<tr><td colspan="3" class="muted">No active pupils in this class.</td></tr>`;
    } catch (err) {
      att.body.innerHTML = `<tr><td colspan="3" class="muted">Attendance could not be loaded.</td></tr>`;
      att.message.textContent = `Could not load attendance: ${err.message}`;
    }
  }

  att.session.addEventListener("change", loadAttendance);
  att.cls.addEventListener("change", loadAttendance);

  att.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const rows = [];
    for (const tr of att.body.querySelectorAll("tr[data-student]")) {
      const opened = tr.querySelector('input[name="times_school_opened"]').value;
      const present = tr.querySelector('input[name="times_present"]').value;
      if (opened === "" && present === "") continue;
      if (opened === "" || present === "") {
        att.message.textContent = "Enter both numbers for each pupil you record, or leave the row blank.";
        return;
      }
      rows.push({ student_id: Number(tr.dataset.student), times_school_opened: Number(opened), times_present: Number(present) });
    }
    if (!rows.length) {
      att.message.textContent = "Enter attendance for at least one pupil.";
      return;
    }
    try {
      const data = await profileFetch("/api/dashboard/attendance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: Number(att.session.value), class_id: Number(att.cls.value), rows }),
      });
      att.message.textContent = `Attendance saved for ${data.saved} pupil(s).`;
    } catch (err) {
      att.message.textContent = `Could not save: ${err.message}`;
    }
  });

  // ---- term report for one pupil ----

  const rep = { student: $("resultsStudent"), session: $("resultsSession"), form: $("resultsForm"), summary: $("resultsSummary"), body: $("resultsBody"), attendance: $("reportAttendance"), skills: $("reportSkills"), data: null };

  function refreshReportSelects() {
    const classIds = myAssignments.unrestricted ? null : new Set(myAssignments.assignments.map((a) => String(a.class_id)));
    const pupils = classIds ? academicData.students.filter((s) => classIds.has(String(s.current_class_id))) : academicData.students;
    fillSelect(rep.student, pupils, pupilLabel, "Select pupil");
    fillSelect(rep.session, academicData.sessions, termLabel, "Select term", rep.session.value || currentTermId());
  }

  rep.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!rep.student.value || !rep.session.value) {
      rep.summary.textContent = "Choose a pupil and a term.";
      return;
    }
    try {
      const data = await profileFetch(`/api/dashboard/term-report?student_id=${encodeURIComponent(rep.student.value)}&session_id=${encodeURIComponent(rep.session.value)}`);
      rep.data = data;
      const name = `${data.student.first_name} ${data.student.last_name}`;
      rep.summary.textContent = data.subjects.length ? `${name}: ${data.subjects.length} subject(s) recorded this term.` : `${name}: no subject results recorded for this term.`;
      rep.body.innerHTML = data.subjects.length
        ? data.subjects.map((row) => `<tr>
            <td>${escapeHtml(row.subject_name)}</td>
            <td>${escapeHtml(row.ca1 ?? "—")}</td><td>${escapeHtml(row.ca2 ?? "—")}</td><td>${escapeHtml(row.exam ?? "—")}</td>
            <td>${escapeHtml(row.total ?? "—")}</td><td>${escapeHtml(row.grade ?? "—")}</td><td>${escapeHtml(row.comment || "—")}</td>
          </tr>`).join("")
        : `<tr><td colspan="7" class="muted">No results for this selection.</td></tr>`;
      rep.attendance.textContent = data.attendance
        ? `Attendance: present ${data.attendance.times_present} of ${data.attendance.times_school_opened} times school was open.`
        : "Attendance: not recorded.";
      const ratingText = data.ratings.length
        ? data.ratings.map((item) => `${item.trait} ${item.rating}`).join(", ")
        : "none recorded";
      rep.skills.textContent = `Skills ratings (1 to 5): ${ratingText}.${data.strengths ? ` Notes: ${data.strengths}` : ""}`;
    } catch (err) {
      rep.summary.textContent = `Could not load the report: ${err.message}`;
      rep.body.innerHTML = `<tr><td colspan="7" class="muted">Report unavailable.</td></tr>`;
      rep.attendance.textContent = "";
      rep.skills.textContent = "";
    }
  });

  $("printTermReport").addEventListener("click", () => {
    const data = rep.data;
    if (!data) {
      rep.summary.textContent = "View a term report before printing.";
      return;
    }
    const term = academicData.sessions.find((item) => String(item.id) === String(rep.session.value));
    const schoolClass = academicData.classes.find((item) => String(item.id) === String(data.student.current_class_id));
    const photo = data.student.passport_photo_url
      ? `<img src="${escapeHtml(data.student.passport_photo_url)}" alt="Student passport photo" />`
      : `<div class="print-avatar">${escapeHtml(`${data.student.first_name?.[0] || ""}${data.student.last_name?.[0] || ""}`)}</div>`;
    const rows = data.subjects.map((row) => `<tr>
      <td>${escapeHtml(row.subject_name)}</td><td>${escapeHtml(row.ca1 ?? "—")}</td><td>${escapeHtml(row.ca2 ?? "—")}</td>
      <td>${escapeHtml(row.exam ?? "—")}</td><td>${escapeHtml(row.total ?? "—")}</td><td>${escapeHtml(row.grade ?? "—")}</td>
      <td>${escapeHtml(row.comment || "—")}</td></tr>`).join("");
    const area = document.getElementById("reportPrintArea") || document.createElement("section");
    area.id = "reportPrintArea";
    area.className = "print-only report-print-area";
    area.innerHTML = `
      <header class="report-print-header">${data.school.logo_url ? `<img src="${escapeHtml(data.school.logo_url)}" alt="School logo" />` : ""}
        <div><h1>${escapeHtml(data.school.name)}</h1><p>${escapeHtml(data.school.motto)}</p><p>${escapeHtml(data.school.address)} ${escapeHtml(data.school.contact)}</p></div></header>
      <h2>Student Report Card</h2>
      <div class="report-print-biodata">${photo}<div>
        <strong>${escapeHtml(`${data.student.first_name} ${data.student.last_name}`)}</strong>
        <span>Admission No: ${escapeHtml(data.student.admission_number)}</span>
        <span>Class: ${escapeHtml(schoolClass ? classLabel(schoolClass) : "—")}</span>
        <span>Sex: ${escapeHtml(data.student.sex || "—")} &nbsp; Date of birth: ${escapeHtml(data.student.date_of_birth || "—")}</span>
        <span>Term: ${escapeHtml(term ? termLabel(term) : "—")}</span>
      </div></div>
      <table class="report-print-table"><thead><tr><th>Subject</th><th>CA1</th><th>CA2</th><th>Exam</th><th>Total</th><th>Grade</th><th>Remark</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7">No results recorded.</td></tr>'}</tbody></table>
      <div class="report-print-summary"><strong>Overall total: ${escapeHtml(data.summary.overall_total)}</strong>
        <strong>Overall average: ${escapeHtml(data.summary.overall_average)}%</strong>
        <strong>Class position: —</strong></div>
      <p>Attendance: ${data.attendance ? `${escapeHtml(data.attendance.times_present)} of ${escapeHtml(data.attendance.times_school_opened)} school days` : "Not recorded"}.</p>
      <p>Class teacher remark: ______________________________________________</p>
      <p>Principal remark: _________________________________________________</p>
      <div class="report-print-signatures"><span>Class Teacher Signature</span><span>Principal Signature</span></div>
      <p>Next term resumption date: ____________________</p>`;
    if (!area.isConnected) document.body.append(area);
    document.body.classList.add("printing-report");
    window.addEventListener("afterprint", () => document.body.classList.remove("printing-report"), { once: true });
    window.print();
  });

  // ---- admin: score ratios ----

  const ratioForm = $("scoreRatioForm");
  const ratioTotal = $("scoreRatioTotal");

  function updateRatioTotal() {
    const values = ["ca1", "ca2", "exam"].map((field) => Number(ratioForm.elements[field].value) || 0);
    const sum = values.reduce((a, b) => a + b, 0);
    ratioTotal.textContent = `Total: ${sum} of 100${sum === 100 ? "" : " — must be exactly 100"}`;
  }

  async function loadRatioForm() {
    const data = await profileFetch("/api/dashboard/score-ratio");
    ratio = data.score_ratio;
    for (const field of ["ca1", "ca2", "exam"]) ratioForm.elements[field].value = ratio[field];
    updateRatioTotal();
  }

  ratioForm.addEventListener("input", updateRatioTotal);
  ratioForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = {
      ca1: Number(ratioForm.elements.ca1.value),
      ca2: Number(ratioForm.elements.ca2.value),
      exam: Number(ratioForm.elements.exam.value),
    };
    try {
      const data = await profileFetch("/api/dashboard/score-ratio", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      ratio = data.score_ratio;
      $("scoreRatioMessage").textContent = "Score ratios saved. Teachers will see the new maximums.";
      EdubaseActionBar.clearDirty();
    } catch (err) {
      $("scoreRatioMessage").textContent = `Could not save: ${err.message}`;
    }
  });

  // ---- admin: comment bank ----

  const commentForm = $("commentForm");

  function renderCommentBank() {
    const body = $("commentBankBody");
    body.innerHTML = comments.length
      ? comments.map((item) => `<tr>
          <td>${escapeHtml(item.comment_text)}</td>
          <td>${item.min_percentage === null || item.min_percentage === undefined ? "General (any total)" : `Totals of ${escapeHtml(item.min_percentage)} and above`}</td>
          <td><button type="button" class="secondary small danger" data-delete-comment="${escapeHtml(item.id)}">Remove</button></td>
        </tr>`).join("")
      : `<tr><td colspan="3" class="muted">No comments yet. Add a few for teachers to choose from.</td></tr>`;
  }

  async function loadCommentBank() {
    const data = await profileFetch("/api/dashboard/result-comments");
    comments = data.comments || [];
    renderCommentBank();
  }

  commentForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = commentForm.elements.comment_text.value.trim();
    const minimum = commentForm.elements.min_percentage.value;
    const body = { comment_text: text };
    if (minimum !== "") body.min_percentage = Number(minimum);
    try {
      await profileFetch("/api/dashboard/result-comments", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      commentForm.reset();
      $("commentMessage").textContent = "Comment added.";
      EdubaseActionBar.clearDirty();
      await loadCommentBank();
    } catch (err) {
      $("commentMessage").textContent = `Could not add comment: ${err.message}`;
    }
  });

  $("commentBankBody").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-delete-comment]");
    if (!button) return;
    try {
      await profileFetch(`/api/dashboard/result-comments/${encodeURIComponent(button.dataset.deleteComment)}`, { method: "DELETE" });
      $("commentMessage").textContent = "Comment removed.";
      await loadCommentBank();
    } catch (err) {
      $("commentMessage").textContent = `Could not remove comment: ${err.message}`;
    }
  });

  // ---- admin: subject enrolment ----

  const en = { session: $("enrolSession"), cls: $("enrolClass"), subject: $("enrolSubject"), list: $("enrolmentList"), form: $("enrolmentForm"), message: $("enrolmentMessage") };

  function refreshEnrolSelects() {
    fillSelect(en.session, academicData.sessions, termLabel, "Select term", en.session.value || currentTermId());
    fillSelect(en.cls, academicData.classes, classLabel, "Select class");
    fillSelect(en.subject, academicData.subjects, (item) => `${item.name} (${item.code})`, "Select subject");
  }

  async function loadEnrolment() {
    en.message.textContent = "";
    if (!en.session.value || !en.cls.value || !en.subject.value) {
      en.list.innerHTML = `<p class="muted">Choose a term, class and subject.</p>`;
      return;
    }
    try {
      const query = new URLSearchParams({ session_id: en.session.value, class_id: en.cls.value, subject_id: en.subject.value });
      const data = await profileFetch(`/api/dashboard/subject-enrolments?${query}`);
      const enrolled = new Set(data.enrolled.map(String));
      en.list.innerHTML = data.students.length
        ? data.students.map((pupil) => `<label class="checkbox-label">
            <input type="checkbox" name="student_ids" value="${escapeHtml(pupil.id)}"${enrolled.has(String(pupil.id)) ? " checked" : ""} />
            ${escapeHtml(`${pupil.admission_number} — ${pupil.first_name} ${pupil.last_name}`)}
          </label>`).join("")
        : `<p class="muted">No active pupils are in this class. Add pupils to the class first.</p>`;
    } catch (err) {
      en.list.innerHTML = `<p class="muted">Enrolment could not be loaded.</p>`;
      en.message.textContent = `Could not load enrolment: ${err.message}`;
    }
  }

  en.session.addEventListener("change", loadEnrolment);
  en.cls.addEventListener("change", loadEnrolment);
  en.subject.addEventListener("change", loadEnrolment);

  en.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const studentIds = [...en.list.querySelectorAll('input[name="student_ids"]:checked')].map((input) => Number(input.value));
    try {
      const data = await profileFetch("/api/dashboard/subject-enrolments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: Number(en.session.value),
          class_id: Number(en.cls.value),
          subject_id: Number(en.subject.value),
          student_ids: studentIds,
        }),
      });
      en.message.textContent = `Enrolment saved: ${data.enrolled} pupil(s) take this subject.`;
      EdubaseActionBar.clearDirty();
      refreshEntrySelects();
    } catch (err) {
      en.message.textContent = `Could not save: ${err.message}`;
    }
  });

  // ---- refresh on each academic load ----

  // Called by script.js after academic data loads. Keeps unsaved entries in place.
  function refreshResultsEntry() {
    refreshEntrySelects();
    refreshAttendanceSelects();
    refreshReportSelects();
    if (["owner", "admin"].includes(currentRole)) {
      refreshEnrolSelects();
      if (!setupLoaded) {
        setupLoaded = true;
        Promise.all([loadRatioForm(), loadCommentBank()]).catch((err) => {
          $("scoreRatioMessage").textContent = `Could not load ratios: ${err.message}`;
        });
      }
    }
  }

  window.refreshResultsEntry = refreshResultsEntry;
})();
