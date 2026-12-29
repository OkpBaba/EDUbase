(() => {
  const root = document.getElementById("reportPrintRoot");
  const message = document.getElementById("reportPrintMessage");
  let storedSession = null;
  try {
    storedSession = JSON.parse(sessionStorage.getItem("edubase.session") || "null");
  } catch {}
  const token = storedSession?.token || "";
  const path = location.pathname;
  const parts = path.split("/").filter(Boolean);
  const batch = parts[2] === "class";
  const firstId = Number(parts[batch ? 3 : 2]);
  const termId = Number(parts[batch ? 4 : 3]);
  const headers = token
    ? {
      "x-session-token": token,
      ...(storedSession?.school ? { "x-school-slug": storedSession.school } : {}),
    }
    : {};
  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;",
  })[char]);
  const photo = (student) => student.passport_photo_url
    ? `<img src="${escape(student.passport_photo_url)}" alt="Passport photo" />`
    : `<div class="print-avatar">${escape(`${student.first_name?.[0] || ""}${student.last_name?.[0] || ""}`)}</div>`;

  async function fetchJson(url) {
    const response = await fetch(url, { headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Unable to load report");
    return data;
  }

  function renderCard(data) {
    const student = data.student;
    const term = data.term || {};
    const schoolClass = data.student_class || {};
    const subjects = data.subjects || [];
    const school = data.school || {};
    const rows = subjects.map((row) => `<tr>
      <td>${escape(row.subject_name)}</td><td>${escape(row.ca1 ?? "—")}</td><td>${escape(row.ca2 ?? "—")}</td>
      <td>${escape(row.exam ?? "—")}</td><td>${escape(row.total ?? "—")}</td><td>${escape(row.grade ?? "—")}</td>
      <td>${escape(row.average ?? "—")}</td><td>${escape(row.position ?? "—")}</td><td>${escape(row.comment || "—")}</td>
    </tr>`).join("");
    const attendance = data.attendance;
    const ratings = (data.ratings || []).map((item) => `${item.trait}: ${item.rating}`).join(", ") || "Not recorded";
    const accent = escape(school.accent_color || "#d4af37");
    return `<article class="school-report-card" style="--report-accent:${accent}">
      <header class="report-print-header">${school.logo_url ? `<img src="${escape(school.logo_url)}" alt="School logo" />` : ""}
        <div><h1>${escape(school.name)}</h1><p>${escape(school.motto)}</p><p>${escape(school.address)} ${escape(school.contact)}</p></div></header>
      <h2>Student Report Card</h2>
      <div class="report-print-biodata">${photo(student)}<div>
        <strong>${escape(`${student.first_name} ${student.last_name}`)}</strong>
        <span>Admission No: ${escape(student.admission_number)}</span>
        <span>Class: ${escape(schoolClass.name || "—")}</span>
        <span>Sex: ${escape(student.sex || "—")} &nbsp; Date of birth: ${escape(student.date_of_birth || "—")}</span>
        <span>Term: ${escape(`${term.session_name || ""} ${term.term || ""}`.trim() || "—")}</span>
      </div></div>
      <table class="report-print-table"><thead><tr><th>Subject</th><th>CA1</th><th>CA2</th><th>Exam</th><th>Total</th><th>Grade</th><th>Average</th><th>Position</th><th>Remark</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="9">No results recorded.</td></tr>'}</tbody></table>
      <div class="report-print-summary"><strong>Overall total: ${escape(data.summary?.overall_total ?? "—")}</strong>
        <strong>Overall average: ${escape(data.summary?.overall_average ?? "—")}%</strong>
        <strong>Class position: ${escape(data.summary?.position ?? "—")}</strong></div>
      <p>Attendance: ${attendance ? `${escape(attendance.times_present)} of ${escape(attendance.times_school_opened)} school days` : "Not recorded"}.</p>
      <p>Psychomotor / affective: ${escape(ratings)}</p>
      <p>Class teacher remark: ${escape(data.class_teacher_remark || "________________________________")}</p>
      <p>Principal remark: ${escape(data.principal_remark || "________________________________")}</p>
      <div class="report-print-signatures"><span>Class Teacher Signature</span><span>${school.principal_signature_url ? `<img class="principal-signature" src="${escape(school.principal_signature_url)}" alt="Principal signature" />` : ""}${escape(school.principal_name || "Principal")} Signature</span></div>
      <p>Next term resumption date: ${escape(school.next_term_resumption_date || "________________")}</p>
    </article>`;
  }

  async function load() {
    if (!token) throw new Error("Sign in before printing reports.");
    if (!Number.isInteger(firstId) || !Number.isInteger(termId) || firstId < 1 || termId < 1) {
      throw new Error("Invalid report address.");
    }
    if (batch) {
      const students = await fetchJson(`/api/dashboard/class-print-roster?class_id=${firstId}&session_id=${termId}`);
      const reports = await Promise.all(students.students.map((student) =>
        fetchJson(`/api/dashboard/term-report?student_id=${student.id}&session_id=${termId}`)));
      root.innerHTML = reports.map(renderCard).join("");
    } else {
      const data = await fetchJson(`/api/dashboard/term-report?student_id=${firstId}&session_id=${termId}`);
      root.innerHTML = renderCard(data);
    }
  }

  load().catch((err) => {
    message.textContent = err.message;
  });
  document.getElementById("printReportBtn").addEventListener("click", () => window.print());
})();
