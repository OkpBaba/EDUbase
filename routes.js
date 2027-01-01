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
  records: { view: "recordsView", label: "Records" },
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

// Large admin sections are split into pages shown from a menu row. "all" shows every page at once.
const ALL_PAGES = "all";
const SUB_PAGES = {
  students: { list: "Student profiles", add: "Add student" },
  classes: { add: "Add classes", list: "School classes" },
  inventory: { add: "Add item", stock: "Stock", receipts: "Stock receipts", adjustments: "Stock adjustments", purchases: "Purchases", collections: "Collections" },
  staff: { list: "Staff profiles", add: "Add staff" },
  academics: { setup: "Setup", assessments: "Assessments", grading: "Grading", enrolment: "Enrolment", evaluations: "Evaluations" },
  ledger: { purpose: "Payment purpose", store: "Ledger & store" },
  reports: { overview: "Overview", breakdown: "Breakdown", reconciliation: "Reconciliation" },
  "school-page": { "sign-in": "Sign-in page", homepage: "Homepage", portal: "Portal" },
};

// Reads an address such as /dashboard/academics/score-entry into { section, page }.
// Anything unknown returns { section: null }, which means the menu page.
function parseDashboardPath(pathname) {
  const none = { section: null, page: null };
  const parts = pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts[0] !== "dashboard" || parts.length === 1) return none;
  const section = parts[1];
  if (!DASH_SECTIONS[section]) return none;
  if (parts.length === 2) return { section, page: null };
  if (parts.length !== 3) return none;
  const page = parts[2];
  const subPage = SUB_PAGES[section] && (page === ALL_PAGES || SUB_PAGES[section][page]);
  const teacherPage = section === "academics" && TEACHER_PAGES[page];
  return subPage || teacherPage ? { section, page } : none;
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
