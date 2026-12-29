// Dashboard addresses. Each section has its own page: /dashboard/students, /dashboard/academics/score-entry, and so on.
const DASH_SECTIONS = {
  account: { view: "accountView", label: "My password" },
  students: { view: "studentsView", label: "Students" },
  classes: { view: "classesView", label: "Classes" },
  inventory: { view: "inventoryView", label: "Inventory" },
  staff: { view: "staffView", label: "Staff" },
  academics: { view: "academicsView", label: "Academics" },
  payments: { view: "paymentsView", label: "Payments" },
  ledger: { view: "ledgerView", label: "Ledger & Store" },
  reports: { view: "reportsView", label: "Reports" },
  "school-page": { view: "signInView", label: "Sign-in page" },
};

// Teachers open these from the academics section, one at a time.
const TEACHER_PAGES = {
  dashboard: { panel: "teacherDashboardPanel", label: "Dashboard" },
  assignments: { panel: "myAssignmentsPanel", label: "My classes" },
  "score-entry": { panel: "teacherScoreEntryPanel", label: "Enter scores" },
  attendance: { panel: "attendancePanel", label: "Attendance" },
  results: { panel: "teacherResultsPanel", label: "Student results" },
  skills: { panel: "skillsPanel", label: "Skills & conduct" },
};

// Reads an address such as /dashboard/academics/score-entry into { section, page }.
// Anything unknown returns { section: null }, which means the menu page.
function parseDashboardPath(pathname) {
  const parts = pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts[0] !== "dashboard" || parts.length === 1) return { section: null, page: null };
  const section = parts[1];
  if (!DASH_SECTIONS[section]) return { section: null, page: null };
  if (section === "academics" && parts.length === 3) {
    return TEACHER_PAGES[parts[2]] ? { section, page: parts[2] } : { section: null, page: null };
  }
  return parts.length === 2 ? { section, page: null } : { section: null, page: null };
}

function dashboardPathFor(section, page) {
  return page ? `/dashboard/${section}/${page}` : `/dashboard/${section}`;
}

function dashboardSectionForView(viewId) {
  return Object.keys(DASH_SECTIONS).find((key) => DASH_SECTIONS[key].view === viewId) || null;
}

function teacherPageForPanel(panelId) {
  return Object.keys(TEACHER_PAGES).find((key) => TEACHER_PAGES[key].panel === panelId) || null;
}
