const ISSUED_KEY = "edubase_issued_refs_v1";
const DETAILS_KEY = "edubase_receipt_details_v1";
let allTickets = [];
let inventoryItems = [];
let activeRef = null;
// The sign-in page has already checked who this is. Only a short-lived session token is kept, per tab.
const SESSION_KEY = "edubase.session";
let currentRole = "";
let dashboardPollingTimer = null;

function readSession() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; }
}
const session = readSession();

function goToSignIn() {
  const loginUrl = session && session.school
    ? `/school/${encodeURIComponent(session.school)}`
    : "/";
  try { sessionStorage.removeItem(SESSION_KEY); } catch {}
  window.location.replace(loginUrl);
  return new Promise(() => {});
}

// The server enforces permissions; this only hides what a role cannot use.
const ROLE_TABS = {
  bursar: ["paymentsView", "studentsView", "ledgerView", "recordsView", "accountView"],
  storekeeper: ["paymentsView", "ledgerView", "recordsView", "accountView"],
  receptionist: ["recordsView", "accountView"],
  secretary: ["recordsView", "accountView"],
  teacher: ["academicsView", "accountView"],
};

// Each section opens on its own address. The browser's back and forward buttons and the action bar both work with them.
function showMenuHome() {
  document.querySelectorAll(".dashboard-view").forEach((view) => view.classList.add("hidden"));
  const homeId = currentRole === "teacher" ? "teacherMenuHome" : "menuHome";
  document.getElementById(homeId).classList.remove("hidden");
  document.querySelectorAll(".dashboard-tab, .teacher-menu-tab").forEach((tab) => {
    tab.classList.remove("active");
    tab.setAttribute("aria-selected", "false");
  });
  document.querySelectorAll(".dashboard-menu").forEach((menu) => { menu.open = false; });
  document.getElementById("searchInput").classList.add("hidden");
  document.getElementById("refreshBtn").classList.add("hidden");
  EdubaseActionBar.hide();
  document.getElementById(currentRole === "teacher" ? "teacherMenuHomeTitle" : "menuHomeTitle").focus();
}

// Pages in a section that the current role can see. The menu lists only these.
function visibleSubPages(view, section) {
  const roleOk = (node) => !node.dataset.roles || node.dataset.roles.split(" ").includes(currentRole);
  return Object.keys(SUB_PAGES[section]).filter((key) =>
    Array.from(view.querySelectorAll(`[data-page="${key}"]`)).some(roleOk));
}

// Shows one page of a section (or all of them) and draws the page menu above it.
function showSubPage(view, section, pages, subKey) {
  view.querySelectorAll("[data-page]").forEach((node) => {
    node.classList.toggle("page-hidden", subKey !== ALL_PAGES && node.dataset.page !== subKey);
  });
  let nav = view.querySelector(":scope > .subnav");
  if (!nav) {
    nav = document.createElement("nav");
    nav.className = "subnav";
    nav.setAttribute("aria-label", "Pages in this section");
    view.prepend(nav);
  }
  const options = [...pages.map((key) => [key, SUB_PAGES[section][key]]), [ALL_PAGES, "Show everything"]];
  nav.replaceChildren(...options.map(([key, text]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "subnav-tab";
    button.textContent = text;
    const selected = key === subKey;
    button.classList.toggle("active", selected);
    if (selected) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
    button.addEventListener("click", () => navigateTo(dashboardPathFor(section, key)));
    return button;
  }));
}

// Teachers see their own pages in the academics section, so the admin page menu is removed there.
function clearSubPages(view) {
  view.querySelectorAll("[data-page]").forEach((node) => node.classList.remove("page-hidden"));
  view.querySelector(":scope > .subnav")?.remove();
}

function renderRoute(pathname) {
  const { section, page } = parseDashboardPath(pathname);
  if (!section) {
    if (pathname !== "/dashboard") history.replaceState({}, "", "/dashboard");
    return showMenuHome();
  }
  const isTeacher = currentRole === "teacher";
  const info = DASH_SECTIONS[section];
  const view = document.getElementById(info.view);
  const allowed = ROLE_TABS[currentRole];
  const roles = view.dataset.roles ? view.dataset.roles.split(" ") : null;
  const teacherAllowed = !isTeacher || section === "academics" || section === "account";
  if ((allowed && !allowed.includes(info.view)) || (roles && !roles.includes(currentRole)) || !teacherAllowed) {
    history.replaceState({}, "", "/dashboard");
    return showMenuHome();
  }
  const teacherPage = isTeacher ? (page || "dashboard") : null;
  document.getElementById("menuHome").classList.add("hidden");
  document.getElementById("teacherMenuHome").classList.add("hidden");
  document.querySelectorAll(".dashboard-view").forEach((node) => {
    node.classList.toggle("hidden", node.id !== info.view);
  });
  let scope = view;
  let label = info.label;
  if (!isTeacher && SUB_PAGES[section]) {
    const pages = visibleSubPages(view, section);
    const subKey = page && (page === ALL_PAGES || pages.includes(page)) ? page : (pages[0] || ALL_PAGES);
    if (page && page !== subKey) history.replaceState({}, "", dashboardPathFor(section, subKey));
    showSubPage(view, section, pages, subKey);
    label = `${info.label} · ${subKey === ALL_PAGES ? "Show everything" : SUB_PAGES[section][subKey]}`;
  }
  if (isTeacher) {
    clearSubPages(view);
    const target = document.getElementById(TEACHER_PAGES[teacherPage].panel);
    document.querySelectorAll("[data-teacher-section]").forEach((node) => node.classList.toggle("hidden", node !== target));
    document.querySelectorAll(".teacher-menu-tab").forEach((tab) => {
      const selected = tab.dataset.teacherTarget === target.id;
      tab.classList.toggle("active", selected);
      tab.setAttribute("aria-selected", String(selected));
    });
    scope = target;
    label = `${info.label} · ${TEACHER_PAGES[teacherPage].label}`;
  }
  document.querySelectorAll(".dashboard-tab").forEach((tab) => {
    const selected = tab.dataset.view === info.view;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
  });
  document.querySelectorAll(".dashboard-menu").forEach((menu) => { menu.open = false; });
  document.getElementById("searchInput").classList.toggle("hidden", section !== "payments");
  document.getElementById("refreshBtn").classList.toggle("hidden", section !== "payments");
  EdubaseActionBar.show({ label, scope, parent: "/dashboard" });
  scope.setAttribute("tabindex", "-1");
  scope.focus();
  loadSection(info.view, teacherPage);
}

function navigateTo(path, { replace = false, skipRemember = false } = {}) {
  if (!skipRemember && location.pathname !== path && EdubaseActionBar.hasUnsaved()
    && !window.confirm("You have unsaved changes. Leave this page without saving?")) {
    return;
  }
  if (replace) history.replaceState({}, "", path);
  else if (location.pathname !== path) history.pushState({}, "", path);
  if (!skipRemember) EdubaseActionBar.remember(path);
  renderRoute(path);
}

async function loadSection(viewId, teacherPage) {
  if (viewId === "studentsView") {
    await Promise.all([loadClasses(), loadStudents()]);
  } else if (viewId === "classesView") {
    await Promise.all([loadClasses(), loadClassSubjectManager()]);
  } else if (viewId === "inventoryView") {
    try {
      await loadInventoryItems();
    } catch (err) {
      document.getElementById("inventoryMessage").textContent = `Could not load inventory: ${err.message}`;
    }
  } else if (viewId === "staffView") {
    await loadStaff();
  } else if (viewId === "ledgerView") {
    await loadLedger();
  } else if (viewId === "recordsView") {
    await loadRecords();
  } else if (viewId === "academicsView") {
    await loadAcademics();
  } else if (viewId === "reportsView") {
    await loadReports();
  } else if (viewId === "signInView") {
    await loadSignInPage();
  }
}

function applyRole(actor) {
  currentRole = actor.role;
  document.body.dataset.role = actor.role;
  document.getElementById("actorBadge").textContent = `${actor.name} · ${actor.role}`;
  const photo = document.getElementById("actorPhoto");
  const initials = document.getElementById("actorInitials");
  const parts = String(actor.name || "").trim().split(/\s+/);
  if (actor.passportPhotoUrl) {
    photo.src = actor.passportPhotoUrl;
    photo.classList.remove("hidden");
    initials.classList.add("hidden");
  } else {
    photo.classList.add("hidden");
    initials.textContent = parts.slice(0, 2).map((part) => part[0] || "").join("").toUpperCase();
    initials.classList.toggle("hidden", !initials.textContent);
  }
  const isTeacher = actor.role === "teacher";
  document.getElementById("mainDashboardMenu").classList.toggle("hidden", isTeacher);
  document.getElementById("teacherDashboardMenu").classList.toggle("hidden", !isTeacher);
  const allowed = ROLE_TABS[actor.role];
  document.querySelectorAll(".dashboard-tab").forEach((tab) => {
    tab.classList.toggle("hidden", Boolean(allowed) && !allowed.includes(tab.dataset.view));
  });
  document.querySelectorAll("[data-roles]").forEach((node) => {
    node.classList.toggle("hidden", !node.dataset.roles.split(" ").includes(actor.role));
  });
  document.querySelectorAll(".menu-category").forEach((category) => {
    category.classList.toggle("hidden", !category.querySelector(".dashboard-tab:not(.hidden), .teacher-menu-tab:not(.hidden)"));
  });
  renderRoute(location.pathname);
}

EdubaseActionBar.init({
  bar: document.getElementById("actionBar"),
  title: document.getElementById("actionBarTitle"),
  back: document.getElementById("actionBackBtn"),
  save: document.getElementById("actionSaveBtn"),
  status: document.getElementById("actionSaveStatus"),
  parent: "/dashboard",
  navigate: (path) => navigateTo(path, { skipRemember: true }),
});
window.addEventListener("popstate", () => {
  EdubaseActionBar.clearDirty();
  renderRoute(location.pathname);
});
document.querySelectorAll(".teacher-menu-tab").forEach((button) => {
  button.addEventListener("click", () => {
    navigateTo(dashboardPathFor("academics", teacherPageForPanel(button.dataset.teacherTarget)));
  });
});

document.getElementById("myLoginBtn").addEventListener("click", () => navigateTo("/dashboard/account"));
document.getElementById("signOutBtn").addEventListener("click", async () => {
  if (session) await fetch("/api/auth/logout", { method: "POST", headers: { "x-session-token": session.token } }).catch(() => {});
  goToSignIn();
});

async function adminFetch(url, options = {}) {
  if (!session || !session.token) return goToSignIn();
  const headers = new Headers(options.headers || {});
  headers.set("x-session-token", session.token);
  if (session.school) headers.set("x-school-slug", session.school);
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401) return goToSignIn();
  if (response.status === 403) {
    const body = await response.clone().json().catch(() => ({}));
    if (body.code !== "role_forbidden") return goToSignIn();
  }
  return response;
}

function getIssuedRefs() {
  try { return new Set(JSON.parse(localStorage.getItem(ISSUED_KEY) || "[]")); }
  catch { return new Set(); }
}

function getAllDetails() {
  try { return JSON.parse(localStorage.getItem(DETAILS_KEY) || "{}"); }
  catch { return {}; }
}

function saveDetails(ref, details) {
  const all = getAllDetails();
  all[ref] = details;
  localStorage.setItem(DETAILS_KEY, JSON.stringify(all));
}

async function markIssued(ref) {
  try {
    const res = await adminFetch(`/api/tickets/${encodeURIComponent(ref)}/issue`, { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await loadTickets();
  } catch (err) {
    document.getElementById("receiptActionMessage").textContent = `Could not mark ${ref} as issued: ${err.message}`;
  }
}

function formatMoney(amount, currency = "NGN") {
  const num = Number(amount || 0);
  return currency === "NGN"
    ? `₦${num.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
    : `${currency} ${num.toFixed(2)}`;
}

function createItemRow(item = { name: "", qty: "1", amount: "" }) {
  const row = document.createElement("div");
  row.className = "item-row";
  row.innerHTML = `
    <input type="text" class="item-name" placeholder="Item / fee (e.g. Tuition Term 1)" value="${escapeHtml(item.name)}" required />
    <input type="number" class="item-qty" min="1" placeholder="Qty" value="${escapeHtml(item.qty || 1)}" />
    <input type="number" class="item-amount" min="0" step="0.01" placeholder="Amount (₦)" value="${escapeHtml(item.amount)}" />
    <button type="button" class="item-remove" title="Remove item">✕</button>
  `;
  row.querySelector(".item-remove").addEventListener("click", () => {
    const list = document.getElementById("itemsList");
    if (list.children.length > 1) row.remove();
  });
  return row;
}

function setItemRows(items) {
  const list = document.getElementById("itemsList");
  list.innerHTML = "";
  const rows = Array.isArray(items) && items.length ? items : [{ name: "", qty: "1", amount: "" }];
  rows.forEach((it) => list.appendChild(createItemRow(it)));
}

function openReceiptModal(ref) {
  const ticket = allTickets.find((t) => t.payment_reference === ref);
  if (!ticket) return;
  activeRef = ref;

  const saved = {
    date: ticket.payment_date,
    studentName: ticket.student_name,
    parentName: ticket.parent_name,
    studentClass: ticket.student_class,
    issuedBy: ticket.issued_by,
    notes: ticket.notes,
    itemsList: Array.isArray(ticket.items_json) ? ticket.items_json : [],
  };
  const defaultDate = ticket.created_at
    ? new Date(ticket.created_at).toLocaleString()
    : new Date().toLocaleString();

  document.getElementById("modalRef").textContent = ref;
  document.getElementById("modalAmount").textContent = formatMoney(ticket.amount_paid, ticket.currency);
  document.getElementById("fieldRef").value = ref;
  document.getElementById("fieldDate").value = saved.date || defaultDate;
  document.getElementById("fieldStudentName").value = saved.studentName || ticket.payer_name || "";
  document.getElementById("fieldParentName").value = saved.parentName || "";
  document.getElementById("fieldClass").value = saved.studentClass || "";
  document.getElementById("fieldIssuedBy").value = saved.issuedBy || "";
  document.getElementById("fieldNotes").value = saved.notes || "";

  setItemRows(saved.itemsList);
  document.getElementById("receiptModal").classList.remove("hidden");
}

function closeReceiptModal() {
  document.getElementById("receiptModal").classList.add("hidden");
  activeRef = null;
}

async function collectAndSaveForm() {
  if (!activeRef) return null;
  const itemsList = [...document.querySelectorAll("#itemsList .item-row")]
    .map((row) => ({
      name: row.querySelector(".item-name").value.trim(),
      qty: row.querySelector(".item-qty").value.trim() || "1",
      amount: row.querySelector(".item-amount").value.trim(),
    }))
    .filter((it) => it.name.length > 0);

  const details = {
    date: document.getElementById("fieldDate").value.trim(),
    studentName: document.getElementById("fieldStudentName").value.trim(),
    parentName: document.getElementById("fieldParentName").value.trim(),
    studentClass: document.getElementById("fieldClass").value.trim(),
    issuedBy: document.getElementById("fieldIssuedBy").value.trim(),
    notes: document.getElementById("fieldNotes").value.trim(),
    itemsList,
  };
  saveDetails(activeRef, details);
  try {
    const res = await adminFetch(`/api/tickets/${encodeURIComponent(activeRef)}/details`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(details),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    // Local storage remains a fallback until the server is reachable.
  }
  return details;
}

function printReceipt(ref, detailsOverride) {
  const ticket = allTickets.find((t) => t.payment_reference === ref);
  if (!ticket) return;
  const details = detailsOverride || getAllDetails()[ref] || {};
  const isIssued = Boolean(ticket.issued_at) || getIssuedRefs().has(ref);

  document.getElementById("rRef").textContent = ticket.payment_reference;
  document.getElementById("rDate").textContent =
    details.date || (ticket.created_at ? new Date(ticket.created_at).toLocaleString() : "—");
  document.getElementById("rStudentName").textContent = details.studentName || ticket.payer_name || "—";
  document.getElementById("rParentName").textContent = details.parentName || "—";
  document.getElementById("rClass").textContent = details.studentClass || "—";
  document.getElementById("rAmount").textContent = formatMoney(ticket.amount_paid, ticket.currency);
  document.getElementById("rStatus").textContent = ticket.status || "PAID_UNISSUED";
  document.getElementById("rIssuance").textContent = isIssued ? "ISSUED" : "PENDING ISSUE";
  document.getElementById("rIssuedBy").textContent = details.issuedBy || "—";
  document.getElementById("rNotes").textContent = details.notes || "—";
  document.getElementById("rPrintedAt").textContent = new Date().toLocaleString();

  const itemsBody = document.getElementById("rItemsBody");
  const list = Array.isArray(details.itemsList) ? details.itemsList : [];
  itemsBody.innerHTML = list.length
    ? list
        .map(
          (it, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td>${escapeHtml(it.name)}</td>
        <td>${escapeHtml(it.qty || "1")}</td>
        <td>${it.amount ? Number(it.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 }) : "—"}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="4">—</td></tr>`;

  window.print();
}

function render() {
  const query = document.getElementById("searchInput").value.trim().toLowerCase();
  const issuedRefs = getIssuedRefs();

  const filtered = allTickets.filter((t) =>
    `${t.payment_reference || ""} ${t.payer_name || ""}`.toLowerCase().includes(query)
  );

  const totalAmount = allTickets.reduce((sum, t) => sum + Number(t.amount_paid || 0), 0);
  const pendingCount = allTickets.filter((t) =>
    !t.issued_at && !issuedRefs.has(t.payment_reference)
  ).length;

  document.getElementById("totalAmount").textContent = formatMoney(totalAmount);
  document.getElementById("ticketCount").textContent = String(allTickets.length);
  document.getElementById("pendingIssuance").textContent = String(pendingCount);

  const tbody = document.getElementById("ticketsBody");
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No matching payment tickets.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((t) => {
      const isIssued = Boolean(t.issued_at) || issuedRefs.has(t.payment_reference);
      const receiptSummary = getReceiptSummary(t.receipt_dispatches);
      const ticketId = /^\d+$/.test(String(t.id)) ? String(t.id) : "";
      return `
      <tr>
        <td><code>${escapeHtml(t.payment_reference)}</code></td>
        <td>${escapeHtml(t.payer_name || "—")}</td>
        <td>${escapeHtml(formatMoney(t.amount_paid, t.currency))}</td>
        <td class="status-ok">${escapeHtml(t.status || "PAID_UNISSUED")}</td>
        <td class="${isIssued ? "status-ok" : "status-warn"}">
          ${isIssued ? "ISSUED" : "PENDING ISSUE"}
        </td>
        <td><span class="receipt-status ${receiptSummary.className}" title="${escapeHtml(receiptSummary.title)}">${receiptSummary.label}</span></td>
        <td>${t.created_at ? new Date(t.created_at).toLocaleString() : "—"}</td>
        <td>
          <div class="action-group">
            ${
              isIssued
                ? ""
                : `<button class="secondary small" data-issue="${escapeHtml(t.payment_reference)}">Mark Issued</button>`
            }
            <button class="small" data-receipt="${escapeHtml(t.payment_reference)}">Receipt / Print</button>
            <button class="secondary small" data-resend-receipt="${ticketId}" ${ticketId ? "" : "disabled"}>Resend receipt</button>
          </div>
        </td>
      </tr>
    `;
    })
    .join("");

  tbody.querySelectorAll("button[data-issue]").forEach((btn) => {
    btn.addEventListener("click", () => markIssued(btn.dataset.issue));
  });
  tbody.querySelectorAll("button[data-receipt]").forEach((btn) => {
    btn.addEventListener("click", () => openReceiptModal(btn.dataset.receipt));
  });
  tbody.querySelectorAll("button[data-resend-receipt]").forEach((btn) => {
    btn.addEventListener("click", () => resendReceipt(btn.dataset.resendReceipt, btn));
  });
}

function getReceiptSummary(dispatches) {
  const rows = Array.isArray(dispatches) ? dispatches : [];
  if (!rows.length) {
    return { label: "NOT SENT", className: "receipt-status-none", title: "No delivery attempts recorded" };
  }

  const statuses = rows.map((row) => row.status);
  const label = statuses.every((status) => status === "sent")
    ? "SENT"
    : statuses.every((status) => status === "pending")
      ? "PENDING"
      : statuses.every((status) => status === "failed")
        ? "FAILED"
        : "PARTIAL";
  const className = label === "SENT"
    ? "receipt-status-sent"
    : label === "FAILED"
      ? "receipt-status-failed"
      : "receipt-status-pending";
  const title = rows
    .map((row) => `${row.channel}: ${row.status}`)
    .join("; ");
  return { label, className, title };
}

async function resendReceipt(ticketId, button) {
  const message = document.getElementById("receiptActionMessage");
  button.disabled = true;
  button.textContent = "Sending...";
  message.textContent = "";
  try {
    const response = await adminFetch(`/api/dashboard/tickets/${encodeURIComponent(ticketId)}/resend-receipt`, {
      method: "POST",
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    const dispatches = result.dispatches || [];
    const dryRun = dispatches.some((dispatch) =>
      dispatch.status === "pending" && String(dispatch.error_message || "").startsWith("Dry run:")
    );
    message.textContent = !dispatches.length
      ? "No valid email or WhatsApp recipient is available for this ticket."
      : dryRun
        ? "Receipt recorded as pending; configure provider environment variables to enable delivery."
        : "Receipt dispatch recorded. Check the status badge for delivery state.";
    await loadTickets();
  } catch (err) {
    message.textContent = `Receipt resend failed: ${err.message}`;
  } finally {
    button.disabled = false;
    button.textContent = "Resend receipt";
  }
}

async function loadDeliveryStatus() {
  if (currentRole === "teacher") return;
  try {
    const res = await adminFetch("/api/dashboard/deliveries");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const latest = (data.deliveries || [])[0];
    const badge = document.getElementById("deliveryStatus");
    if (!latest) {
      badge.textContent = "Webhook: No deliveries";
      return;
    }
    const outcome = String(latest.outcome).replaceAll("-", " ").toUpperCase();
    badge.textContent = `Webhook: ${outcome}`;
    badge.title = `Received ${new Date(latest.received_at).toLocaleString()} - HTTP ${latest.http_status}`;
  } catch (err) {
    document.getElementById("deliveryStatus").textContent = "Webhook: Status unavailable";
  }
}

async function loadTickets() {
  if (currentRole === "teacher") return;
  try {
    const res = await adminFetch("/api/dashboard/tickets");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    allTickets = data.tickets || [];
    render();
  } catch (err) {
    document.getElementById("ticketsBody").innerHTML =
      `<tr><td colspan="8" class="muted">Could not load tickets (${err.message}). Start the server and check /api/dashboard/tickets.</td></tr>`;
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

async function profileFetch(url, options = {}) {
  const response = await adminFetch(url, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

async function loadClasses() {
  const message = document.getElementById("classMessage");
  try {
    const data = await profileFetch("/api/dashboard/classes");
    const classes = data.classes || [];
    const select = document.getElementById("studentClassSelect");
    const selected = select.value;
    select.replaceChildren(new Option("No class selected", ""));
    for (const item of classes) {
      const label = `${item.level} ${item.name}${item.section ? ` ${item.section}` : ""}`;
      select.add(new Option(label, String(item.id)));
    }

    async function loadClassSubjectManager() {
      const classSelect = document.getElementById("classSubjectsClass");
      const subjectSelect = document.getElementById("classSubjectsList");
      const copySelect = document.getElementById("copyClassSubjectsFrom");
      const [classData, subjectData] = await Promise.all([
        profileFetch("/api/dashboard/classes"),
        profileFetch("/api/dashboard/subjects"),
      ]);
      const previousClass = classSelect.value;
      classSelect.replaceChildren(new Option("Select class", ""));
      copySelect.replaceChildren(new Option("Choose a class", ""));
      for (const schoolClass of classData.classes || []) {
        classSelect.add(new Option(classLabel(schoolClass), String(schoolClass.id)));
        copySelect.add(new Option(classLabel(schoolClass), String(schoolClass.id)));
      }
      subjectSelect.replaceChildren();
      for (const subject of subjectData.subjects || []) {
        subjectSelect.add(new Option(`${subject.name} (${subject.code})`, String(subject.id)));
      }
      classSelect.value = previousClass;
      if (classSelect.value) await loadAssignedClassSubjects();
    }

    async function loadAssignedClassSubjects() {
      const classId = document.getElementById("classSubjectsClass").value;
      const subjectSelect = document.getElementById("classSubjectsList");
      if (!classId) {
        subjectSelect.selectedIndex = -1;
        return;
      }
      const data = await profileFetch(`/api/classes/${encodeURIComponent(classId)}/subjects`);
      const assigned = new Set((data.subjects || []).map((item) => String(item.subject_id)));
      for (const option of subjectSelect.options) option.selected = assigned.has(option.value);
    }

    document.getElementById("classSubjectsClass").addEventListener("change", () => {
      loadAssignedClassSubjects().catch((err) => {
        document.getElementById("classSubjectsMessage").textContent = `Could not load class subjects: ${err.message}`;
      });
    });

    document.getElementById("classSubjectsForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const classId = Number(document.getElementById("classSubjectsClass").value);
      const copyFromClassId = document.getElementById("copyClassSubjectsFrom").value;
      const subjectIds = [...document.getElementById("classSubjectsList").selectedOptions].map((option) => Number(option.value));
      const message = document.getElementById("classSubjectsMessage");
      try {
        await profileFetch(`/api/classes/${encodeURIComponent(classId)}/subjects`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            subject_ids: subjectIds,
            ...(copyFromClassId ? { copy_from_class_id: Number(copyFromClassId) } : {}),
          }),
        });
        message.textContent = "Class subjects saved.";
      } catch (err) {
        message.textContent = `Could not save class subjects: ${err.message}`;
      }
    });
    if ([...select.options].some((option) => option.value === selected)) select.value = selected;
    const classesBody = document.getElementById("classesBody");
    if (classesBody) {
      classesBody.innerHTML = classes.length
        ? classes.map((item) => `<tr>
            <td>${escapeHtml(item.level)}</td>
            <td>${escapeHtml(item.name)}</td>
            <td>${escapeHtml(item.section || "—")}</td>
          </tr>`).join("")
        : `<tr><td colspan="3" class="muted">No classes have been added yet.</td></tr>`;
    }
    if (message) message.textContent = "";
    return classes;
  } catch (err) {
    if (message) message.textContent = `Could not load classes: ${err.message}`;
    const classesBody = document.getElementById("classesBody");
    if (classesBody) classesBody.innerHTML = `<tr><td colspan="3" class="muted">Could not load classes.</td></tr>`;
    return [];
  }
}

function renderStudents(students) {
  const query = document.getElementById("studentSearch").value.trim().toLowerCase();
  const filtered = students.filter((student) =>
    `${student.admission_number} ${student.first_name} ${student.last_name} ${student.guardian_name || ""}`
      .toLowerCase()
      .includes(query)
  );
  const tbody = document.getElementById("studentsBody");
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No matching students.</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered.map((student) => {
    const id = /^\d+$/.test(String(student.id)) ? String(student.id) : "";
    const className = [student.current_class_level, student.current_class_name, student.current_class_section]
      .filter(Boolean)
      .join(" ");
    return `<tr>
      <td>${escapeHtml(student.admission_number)}</td>
      <td>${escapeHtml(`${student.first_name} ${student.last_name}`)}</td>
      <td>${escapeHtml(className || "—")}</td>
      <td>${escapeHtml(student.guardian_name || student.guardian_phone || student.guardian_email || "—")}</td>
      <td>${escapeHtml(student.status)}</td>
      <td><button class="secondary small" data-student-details="${id}" ${id ? "" : "disabled"}>View</button></td>
    </tr>`;
  }).join("");
  tbody.querySelectorAll("button[data-student-details]").forEach((button) => {
    button.addEventListener("click", () => loadStudentDetails(button.dataset.studentDetails));
  });
}

async function loadStudents() {
  const message = document.getElementById("studentMessage");
  try {
    const data = await profileFetch("/api/dashboard/students");
    renderStudents(data.students || []);
    message.textContent = "";
  } catch (err) {
    message.textContent = `Could not load students: ${err.message}`;
  }

  function openProfileEditor(type, profile) {
    const dialog = document.getElementById("profileEditDialog");
    const form = document.getElementById("profileEditForm");
    const fields = [
      ["first_name", "First name", "text"], ["last_name", "Last name", "text"],
      ["sex", "Sex / gender", "text"], ["date_of_birth", "Date of birth", "date"],
      ["religion", "Religion", "text"], ["house_address", "House / residential address", "text"],
      ["medical_conditions", "Medical conditions / deficiencies", "textarea"],
      ["blood_group", "Blood group", "text"], ["genotype", "Genotype", "text"],
      ["emergency_contact_name", "Emergency contact name", "text"],
      ["emergency_contact_phone", "Emergency contact phone", "tel"],
      ["next_of_kin_name", "Next of kin name", "text"], ["next_of_kin_phone", "Next of kin phone", "tel"],
    ];
    if (type === "student") fields.unshift(["admission_number", "Admission number", "text"], ["guardian_name", "Guardian name", "text"], ["guardian_phone", "Guardian phone", "tel"], ["guardian_email", "Guardian email", "email"]);
    if (type === "staff") fields.unshift(["staff_code", "Staff code", "text"], ["role", "Role", "text"], ["email", "Email", "email"], ["phone", "Phone", "tel"], ["status", "Status", "text"]);
    form.innerHTML = fields.map(([name, label, kind]) => kind === "textarea"
      ? `<label>${label}<textarea name="${name}" rows="2">${escapeHtml(profile[name] || "")}</textarea></label>`
      : `<label>${label}<input name="${name}" type="${kind}" value="${escapeHtml(profile[name] || "")}" /></label>`
    ).join("") + `<label>Passport photo<input name="passport_photo" type="file" accept="image/jpeg,image/png,image/webp" /></label>
      ${type === "student" ? `<label>Class<select name="current_class_id" id="profileEditClass"></select></label>` : ""}
      <div class="form-actions"><button type="submit">Save profile</button></div>`;
    document.getElementById("profileEditTitle").textContent = `Edit ${type} profile`;
    document.getElementById("profileEditMessage").textContent = "";
    if (type === "student") {
      const select = document.getElementById("profileEditClass");
      select.add(new Option("No class selected", ""));
      for (const schoolClass of academicData.classes || []) select.add(new Option(classLabel(schoolClass), String(schoolClass.id)));
      select.value = profile.current_class_id || "";
    }
    form.onsubmit = async (event) => {
      event.preventDefault();
      const body = Object.fromEntries(new FormData(form).entries());
      body.id = profile.id;
      if (type === "student") body.current_class_id = body.current_class_id || null;
      delete body.passport_photo;
      try {
        const photo = await passportPhotoDataUrl(form);
        if (photo) body.passport_photo_url = photo;
        delete body.passport_photo_url;
        await profileFetch(`/api/dashboard/${type === "student" ? "students" : "staff"}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (photo) {
          await profileFetch(`/api/${type === "student" ? "students" : "staff"}/${encodeURIComponent(profile.id)}/photo`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ passport_photo_url: photo }),
          });
        }
        document.getElementById("profileEditMessage").textContent = "Profile saved.";
        if (type === "student") await loadStudents();
        else await loadStaff();
      } catch (err) {
        document.getElementById("profileEditMessage").textContent = `Could not save profile: ${err.message}`;
      }
    };
    dialog.showModal();
  }
}

async function loadStudentDetails(id) {
  const section = document.getElementById("studentHistory");
  try {
    const data = await profileFetch(`/api/dashboard/students/${encodeURIComponent(id)}`);
    const student = data.student;
    const ledgerRows = (data.ledger_entries || []).map((entry) => `
      <tr>
        <td>${escapeHtml(entry.payment_reference)}</td>
        <td>${escapeHtml(entry.student_class)}</td>
        <td>${escapeHtml(entry.item_name)}</td>
        <td>${escapeHtml(entry.quantity)}</td>
        <td>${escapeHtml(formatMoney(entry.amount, entry.currency))}</td>
      </tr>`).join("");
    const issuanceRows = (data.store_issuances || []).map((entry) => `
      <tr>
        <td>${escapeHtml(entry.item_name)}</td>
        <td>${escapeHtml(entry.issued_quantity)}</td>
        <td>${escapeHtml(entry.issued_by || "—")}</td>
        <td>${escapeHtml(entry.issued_at ? new Date(entry.issued_at).toLocaleString() : "—")}</td>
      </tr>`).join("");
    section.innerHTML = `
      <h2>${escapeHtml(student.first_name)} ${escapeHtml(student.last_name)} — Linked Records</h2>
      ${student.passport_photo_url ? `<img class="profile-photo" src="${escapeHtml(student.passport_photo_url)}" alt="Student passport photo" />` : `<div class="avatar-fallback">${escapeHtml(`${student.first_name?.[0] || ""}${student.last_name?.[0] || ""}`)}</div>`}
      <button type="button" class="secondary" id="editStudentProfile" data-id="${escapeHtml(student.id)}">Edit student profile</button>
      <h3>Ledger entries</h3>
      <div class="table-wrap"><table>
        <thead><tr><th>Payment ref</th><th>Class</th><th>Item</th><th>Qty</th><th>Amount</th></tr></thead>
        <tbody>${ledgerRows || `<tr><td colspan="5" class="muted">No linked ledger entries.</td></tr>`}</tbody>
      </table></div>
      <h3>Store issuances</h3>
      <div class="table-wrap"><table>
        <thead><tr><th>Item</th><th>Issued qty</th><th>Issued by</th><th>Issued at</th></tr></thead>
        <tbody>${issuanceRows || `<tr><td colspan="4" class="muted">No linked store issuances.</td></tr>`}</tbody>
      </table></div>`;
    document.getElementById("editStudentProfile").addEventListener("click", () => openProfileEditor("student", student));
    section.classList.remove("hidden");
  } catch (err) {
    section.textContent = `Could not load student details: ${err.message}`;
    section.classList.remove("hidden");
  }
}

async function loadStaff() {
  const message = document.getElementById("staffMessage");
  try {
    const [data, classData] = await Promise.all([
      profileFetch("/api/dashboard/staff"),
      profileFetch("/api/dashboard/classes"),
    ]);
    const classSelect = document.getElementById("teacherClassAssignments");
    const selectedClassIds = new Set([...classSelect.selectedOptions].map((option) => option.value));
    classSelect.replaceChildren();
    for (const schoolClass of classData.classes || []) {
      const option = new Option(classLabel(schoolClass), String(schoolClass.id));
      option.selected = selectedClassIds.has(option.value);
      classSelect.add(option);
    }
    const query = document.getElementById("staffSearch").value.trim().toLowerCase();
    const filtered = (data.staff || []).filter((person) =>
      `${person.staff_code} ${person.first_name} ${person.last_name} ${person.role} ${person.email || ""} ${person.phone || ""}`
        .toLowerCase()
        .includes(query)
    );
    const tbody = document.getElementById("staffBody");
    tbody.innerHTML = filtered.length
      ? filtered.map((person) => `<tr>
          <td>${escapeHtml(person.staff_code)}</td>
          <td>${escapeHtml(`${person.first_name} ${person.last_name}`)}</td>
          <td><span class="badge badge-${escapeHtml(person.role)}">${escapeHtml(person.role)}</span></td>
          <td>${escapeHtml(person.email || person.phone || "—")}</td>
          <td><span class="badge badge-${escapeHtml(person.status)}">${escapeHtml(person.status)}</span></td>
          <td><button type="button" class="secondary small" data-password="${escapeHtml(person.id)}">${person.has_login ? "Reset password" : "Set password"}</button>
            <span class="badge ${person.has_login ? "badge-has-login" : "badge-no-login"}">${person.has_login ? "Has a password" : "No password"}</span>
            <button type="button" class="secondary small" data-edit-staff="${escapeHtml(person.id)}">Edit</button>
            ${person.role === "teacher" ? `<button type="button" class="secondary small" data-assign="${escapeHtml(person.id)}" data-name="${escapeHtml(`${person.first_name} ${person.last_name}`)}">Assignments</button>` : ""}</td>
        </tr>`).join("")
      : `<tr><td colspan="6" class="muted">No matching staff profiles.</td></tr>`;
    tbody.querySelectorAll("button[data-password]").forEach((button) => {
      button.addEventListener("click", () => setStaffPassword(button.dataset.password));
    });
    tbody.querySelectorAll("button[data-edit-staff]").forEach((button) => {
      button.addEventListener("click", () => {
        const person = (data.staff || []).find((item) => String(item.id) === button.dataset.editStaff);
        if (person) openProfileEditor("staff", person);
      });
    });
    tbody.querySelectorAll("button[data-assign]").forEach((button) => {
      button.addEventListener("click", () => openAssignments(button.dataset.assign, button.dataset.name));
    });
    message.textContent = "";
  } catch (err) {
    message.textContent = `Could not load staff: ${err.message}`;
  }
}

async function setStaffPassword(id) {
  const password = window.prompt("New password for this staff member (at least 8 characters):");
  if (password === null) return;
  const message = document.getElementById("staffMessage");
  try {
    await profileFetch(`/api/dashboard/staff/${encodeURIComponent(id)}/password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    await loadStaff();
    message.textContent = "Password saved. They sign in with their staff code.";
  } catch (err) {
    message.textContent = `Could not set password: ${err.message}`;
  }
}

let assignStaffId = null;

async function openAssignments(staffId, name) {
  assignStaffId = staffId;
  document.getElementById("assignmentTitle").textContent = `Teaching assignments — ${name}`;
  document.getElementById("assignmentPanel").classList.remove("hidden");
  const [classes, subjects] = await Promise.all([
    profileFetch("/api/dashboard/classes"),
    profileFetch("/api/dashboard/subjects"),
  ]);
  populateAcademicSelect("assignmentClass", classes.classes || [], classLabel, "Select class");
  const subjectSelect = document.getElementById("assignmentSubject");
  subjectSelect.replaceChildren(new Option("Whole class (all subjects, attendance and skills)", ""));
  for (const subject of subjects.subjects || []) subjectSelect.add(new Option(subject.name, String(subject.id)));
  await renderAssignments();
  document.getElementById("assignmentPanel").scrollIntoView({ block: "nearest" });
}

async function renderAssignments() {
  const body = document.getElementById("assignmentBody");
  const data = await profileFetch("/api/dashboard/teaching-assignments");
  const mine = (data.assignments || []).filter((a) => String(a.staff_id) === String(assignStaffId));
  body.innerHTML = mine.length
    ? mine.map((a) => `<tr><td>${escapeHtml(a.class_name)}</td>
        <td>${a.subject_id ? escapeHtml(a.subject_name) : "Whole class (all subjects, attendance and skills)"}</td>
        <td><button type="button" class="secondary small danger" data-remove="${escapeHtml(a.id)}">Remove</button></td></tr>`).join("")
    : `<tr><td colspan="3" class="muted">No assignments yet. This teacher cannot enter anything until you add one.</td></tr>`;
  body.querySelectorAll("button[data-remove]").forEach((button) => {
    button.addEventListener("click", async () => {
      const message = document.getElementById("assignmentMessage");
      try {
        await profileFetch(`/api/dashboard/teaching-assignments/${encodeURIComponent(button.dataset.remove)}`, { method: "DELETE" });
        message.textContent = "Assignment removed.";
        await renderAssignments();
      } catch (err) {
        message.textContent = `Could not remove: ${err.message}`;
      }
    });
  });
}

function syncLedgerInventoryItem() {
  const select = document.getElementById("ledgerInventoryItem");
  const nameInput = document.getElementById("ledgerItem");
  const priceInput = document.getElementById("ledgerPrice");
  const item = inventoryItems.find((entry) => String(entry.id) === select.value);
  if (!item) {
    if (nameInput.dataset.inventorySelected === "true") {
      nameInput.value = "";
      priceInput.value = "";
    }
    nameInput.readOnly = false;
    priceInput.readOnly = false;
    nameInput.dataset.inventorySelected = "false";
    return;
  }
  nameInput.value = item.name;
  priceInput.value = item.unit_price;
  nameInput.readOnly = true;
  priceInput.readOnly = true;
  nameInput.dataset.inventorySelected = "true";
}

async function loadInventoryItems() {
  const data = await profileFetch("/api/dashboard/inventory-items");
  inventoryItems = data.items || [];

  const classSelect = document.getElementById("inventoryApplicableClass");
  if (classSelect) {
    const classes = await profileFetch("/api/dashboard/classes");
    classSelect.replaceChildren(new Option("All classes", ""));
    for (const schoolClass of classes.classes || []) {
      classSelect.add(new Option(classLabel(schoolClass), String(schoolClass.id)));
    }
  }

  const select = document.getElementById("ledgerInventoryItem");
  const previousItem = select.value;
  select.replaceChildren(new Option("Other fee / custom item", ""));
  for (const item of inventoryItems) {
    select.add(new Option(
      `${item.name} — ${Number(item.quantity_on_hand)} available`,
      String(item.id)
    ));
  }
  if ([...select.options].some((option) => option.value === previousItem)) select.value = previousItem;
  syncLedgerInventoryItem();

  const tbody = document.getElementById("inventoryItemsBody");
  tbody.innerHTML = inventoryItems.length
    ? inventoryItems.map((item) => `<tr>
        <td>${escapeHtml(item.name)}</td>
        <td>${escapeHtml(formatMoney(item.unit_price))}</td>
        <td>${escapeHtml(Number(item.quantity_on_hand))}${Number(item.quantity_on_hand) <= Number(item.low_stock_threshold) ? ' <span class="badge badge-no-login">LOW</span>' : ""}</td>
        <td>${escapeHtml(item.category || "—")}<br><small>${escapeHtml(item.stock_code || "")}</small></td>
        <td><form class="restock-form" data-restock-item="${escapeHtml(item.id)}">
          <input name="quantity" type="number" min="0.001" step="0.001" required aria-label="Quantity to add for ${escapeHtml(item.name)}" />
          <button type="submit" class="secondary small">Add stock</button>
        </form></td>
      </tr>`).join("")
    : `<tr><td colspan="5" class="muted">No inventory items have been added yet.</td></tr>`;

  tbody.querySelectorAll("form[data-restock-item]").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const message = document.getElementById("inventoryMessage");
      const button = form.querySelector("button");
      button.disabled = true;
      try {
        const result = await profileFetch(
          `/api/dashboard/inventory-items/${encodeURIComponent(form.dataset.restockItem)}/restock`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ quantity: form.elements.quantity.value }),
          }
        );
        message.textContent = `Added ${result.quantity_added} to stock.`;
        await loadInventoryItems();
      } catch (err) {
        message.textContent = `Could not add stock: ${err.message}`;
      } finally {
        button.disabled = false;
      }
    });
  });
}

document.getElementById("assignmentClose").addEventListener("click", () => {
  document.getElementById("assignmentPanel").classList.add("hidden");
});
document.getElementById("assignmentForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = document.getElementById("assignmentMessage");
  const subject = document.getElementById("assignmentSubject").value;
  try {
    await profileFetch("/api/dashboard/teaching-assignments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        staff_id: Number(assignStaffId),
        class_id: Number(document.getElementById("assignmentClass").value),
        subject_id: subject ? Number(subject) : null,
      }),
    });
    message.textContent = "Assignment added.";
    await renderAssignments();
  } catch (err) {
    message.textContent = `Could not add: ${err.message}`;
  }
});

async function loadLedger() {
  const message = document.getElementById("storeMessage");
  try {
    const canRecord = ["owner", "admin", "bursar"].includes(currentRole);
    const canIssue = ["owner", "admin", "storekeeper"].includes(currentRole);
    const { entries } = await profileFetch("/api/dashboard/ledger");
    if (canRecord) {
      const [tickets, students] = await Promise.all([
        profileFetch("/api/dashboard/tickets"),
        profileFetch("/api/dashboard/students"),
      ]);
      await loadInventoryItems();
      populateAcademicSelect("ledgerPayment",
        (tickets.tickets || []).map((t) => ({ ...t, id: t.payment_reference })),
        (t) => `${t.payment_reference} — ${t.payer_name || "Unknown payer"} — ${formatMoney(t.amount_paid, t.currency)}`,
        "Select payment");
      populateAcademicSelect("ledgerStudent", students.students || [],
        (x) => `${x.admission_number} — ${x.first_name} ${x.last_name}`, "Select student");
    }
    const tbody = document.getElementById("ledgerBody");
    tbody.innerHTML = entries.length ? entries.map((e) => {
      const owed = Math.round((Number(e.quantity) - Number(e.issued_quantity)) * 1000) / 1000;
      const action = owed <= 0 ? '<span class="status-ok">COMPLETE</span>' : canIssue
        ? `<div class="action-group"><input class="issue-qty" type="number" min="0.001" max="${owed}" step="0.001" value="${owed}" aria-label="Quantity to hand over" /><button type="button" class="small" data-entry="${escapeHtml(e.id)}">Issue</button></div>`
        : '<span class="status-warn">OWED</span>';
      return `<tr>
        <td><code>${escapeHtml(e.payment_reference)}</code></td>
        <td>${escapeHtml(e.first_name ? `${e.first_name} ${e.last_name}` : "—")}</td>
        <td>${escapeHtml(e.item_name)}</td>
        <td>${escapeHtml(Number(e.quantity))}</td>
        <td>${escapeHtml(formatMoney(e.amount, e.currency))}</td>
        <td>${escapeHtml(Number(e.issued_quantity))} of ${escapeHtml(Number(e.quantity))}</td>
        <td>${action}</td>
      </tr>`;
    }).join("") : `<tr><td colspan="7" class="muted">No ledger lines yet.</td></tr>`;
    tbody.querySelectorAll("button[data-entry]").forEach((button) => {
      button.addEventListener("click", () => issueFromStore(button));
    });
    message.textContent = "";
  } catch (err) {
    message.textContent = `Could not load the ledger: ${err.message}`;
  }
}

async function issueFromStore(button) {
  const quantity = button.parentElement.querySelector(".issue-qty").value;
  if (!window.confirm(`Record ${quantity} as handed over? This cannot be undone.`)) return;
  button.disabled = true;
  try {
    await profileFetch("/api/dashboard/store-issuances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ledger_entry_id: Number(button.dataset.entry), quantity: Number(quantity) }),
    });
    await loadLedger();
  } catch (err) {
    document.getElementById("storeMessage").textContent = `Could not issue: ${err.message}`;
    button.disabled = false;
  }
}

document.getElementById("ledgerForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = document.getElementById("ledgerMessage");
  const value = (id) => document.getElementById(id).value;
  if (!window.confirm("Ledger lines are permanent. Save this one?")) return;
  const submit = event.submitter;
  submit.disabled = true;
  try {
    const result = await profileFetch("/api/dashboard/ledger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        payment_reference: value("ledgerPayment"),
        student_id: Number(value("ledgerStudent")),
        items: [{
          item_name: value("ledgerItem"),
          quantity: value("ledgerQty"),
          unit_amount: value("ledgerPrice"),
          inventory_item_id: value("ledgerInventoryItem") || null,
        }],
      }),
    });
    document.getElementById("ledgerInventoryItem").value = "";
    syncLedgerInventoryItem();
    document.getElementById("ledgerItem").value = "";
    document.getElementById("ledgerPrice").value = "";
    message.textContent = `Saved. ${formatMoney(result.remaining)} of this payment is still unallocated.`;
    await loadLedger();
  } catch (err) {
    message.textContent = `Could not save: ${err.message}`;
  } finally {
    submit.disabled = false;
  }
});
document.getElementById("ledgerInventoryItem").addEventListener("change", syncLedgerInventoryItem);

document.getElementById("inventoryItemForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const message = document.getElementById("inventoryMessage");
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const body = Object.fromEntries(new FormData(form).entries());
    body.applicable_class_id = body.applicable_class_id ? Number(body.applicable_class_id) : null;
    body.low_stock_threshold = body.low_stock_threshold === "" ? 0 : Number(body.low_stock_threshold);
    const result = await profileFetch("/api/dashboard/inventory-items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    form.reset();
    message.textContent = `Added ${result.item.name} to inventory.`;
    await loadInventoryItems();
  } catch (err) {
    message.textContent = `Could not add inventory item: ${err.message}`;
  } finally {
    button.disabled = false;
  }
});

const classLabel = (item) => `${item.level} ${item.name}${item.section ? ` ${item.section}` : ""}`;
let myAssignments = { unrestricted: true, assignments: [], traits: {} };
let academicData = {
  classes: [],
  sessions: [],
  subjects: [],
  students: [],
  staff: [],
  assessments: [],
  scores: [],
  questions: [],
  gradingScale: null,
};

function populateAcademicSelect(id, rows, labelFor, placeholder, optional = false) {
  const select = document.getElementById(id);
  const selected = select.value;
  select.replaceChildren(new Option(placeholder, ""));
  for (const row of rows) select.add(new Option(labelFor(row), String(row.id)));
  if ([...select.options].some((option) => option.value === selected)) select.value = selected;
  if (optional) select.required = false;
}

function renderAcademicLists() {
  const rows = (items, columns, emptyMessage) => items.length
    ? items.map((item) => `<tr>${columns.map((column) => `<td>${escapeHtml(column(item))}</td>`).join("")}</tr>`).join("")
    : `<tr><td colspan="${columns.length}" class="muted">${emptyMessage}</td></tr>`;

  document.getElementById("subjectsBody").innerHTML = rows(
    academicData.subjects,
    [(item) => item.code, (item) => item.name],
    "No subjects found."
  );
  document.getElementById("sessionsBody").innerHTML = rows(
    academicData.sessions,
    [(item) => item.session_name, (item) => item.term, (item) => item.is_current ? "Yes" : "No"],
    "No sessions found."
  );
  document.getElementById("assessmentsBody").innerHTML = rows(
    academicData.assessments,
    [
      (item) => item.title,
      (item) => item.class_name,
      (item) => item.subject_name,
      (item) => `${item.session_name} — ${item.term}`,
      (item) => String(item.type).toUpperCase(),
      (item) => item.max_score,
    ],
    "No assessments found."
  );
  document.getElementById("teacherClassCount").textContent = String(
    new Set((myAssignments.assignments || []).map((item) => item.class_id)).size
  );
  document.getElementById("teacherSubjectCount").textContent = String(
    (myAssignments.assignments || []).filter((item) => item.subject_id !== null).length
  );
  document.getElementById("questionsBody").innerHTML = rows(
    academicData.questions,
    [
      (item) => item.question_text,
      (item) => item.class_name,
      (item) => item.subject_name,
      (item) => String(item.assessment_type).toUpperCase(),
      (item) => JSON.stringify(item.options_json || []),
      (item) => item.correct_answer,
    ],
    "No questions found."
  );
}

// A teacher can only pick subjects they teach in the chosen class (all subjects for their own form class).
function limitSubjectsToClass(classSelectId, subjectSelectId) {
  if (myAssignments.unrestricted) return;
  const classId = document.getElementById(classSelectId).value;
  const select = document.getElementById(subjectSelectId);
  const mine = myAssignments.assignments.filter((a) => String(a.class_id) === classId);
  const formTeacher = mine.some((a) => a.subject_id === null);
  const allowed = new Set(mine.filter((a) => a.subject_id !== null).map((a) => String(a.subject_id)));
  const previous = select.value;
  [...select.options].forEach((option) => {
    if (!option.value) return;
    option.hidden = !(formTeacher || allowed.has(option.value));
    option.disabled = option.hidden;
  });
  if (previous && select.selectedOptions[0]?.disabled) select.value = "";
}

function renderMyAssignments() {
  const text = document.getElementById("myAssignmentsText");
  if (!text || myAssignments.unrestricted) return;
  const list = myAssignments.assignments;
  if (!list.length) {
    text.textContent = "You have not been assigned any classes or subjects yet. Ask your school admin to assign them to you.";
    return;
  }
  const forms = list.filter((a) => a.subject_id === null).map((a) => a.class_name);
  const subjects = list.filter((a) => a.subject_id !== null).map((a) => `${a.subject_name} (${a.class_name})`);
  text.textContent = [
    forms.length ? `Class teacher of: ${forms.join(", ")}.` : "",
    subjects.length ? `You teach: ${subjects.join(", ")}.` : "",
  ].filter(Boolean).join(" ");
}

function refreshSkillsSelects() {
  const classes = myAssignments.unrestricted
    ? academicData.classes
    : academicData.classes.filter((c) => myAssignments.assignments.some((a) => a.subject_id === null && String(a.class_id) === String(c.id)));
  populateAcademicSelect("skillsClass", classes, classLabel, classes.length ? "Select class" : "No class assigned as class teacher");
  populateAcademicSelect("skillsSession", academicData.sessions, (item) => `${item.session_name} — ${item.term}`, "Select session");
  const selectedTerm = document.getElementById("academicTermFilter").value;
  if (selectedTerm && [...document.getElementById("skillsSession").options].some((option) => option.value === selectedTerm)) {
    document.getElementById("skillsSession").value = selectedTerm;
  }
  const classId = document.getElementById("skillsClass").value;
  populateAcademicSelect("skillsStudent",
    academicData.students.filter((st) => classId && String(st.current_class_id) === classId),
    (item) => `${item.admission_number} — ${item.first_name} ${item.last_name}`, "Select student");
}

const SKILL_LABELS = { psychomotor: "Psychomotor", affective: "Affective (behaviour)", physical_health: "Physical fitness & health", punctuality: "Punctuality", spirituality: "Spirituality" };

function buildSkillsGrid(traits, ratings = []) {
  const current = new Map(ratings.map((r) => [`${r.domain}|${r.trait}`, r.rating]));
  document.getElementById("skillsGrid").innerHTML = Object.entries(traits).map(([domain, names]) => `
    <fieldset><legend>${escapeHtml(SKILL_LABELS[domain] || domain)}</legend>
    ${names.map((trait) => `<label>${escapeHtml(trait)}
      <select data-domain="${escapeHtml(domain)}" data-trait="${escapeHtml(trait)}">
        <option value="">—</option>
        ${[1, 2, 3, 4, 5].map((n) => `<option value="${n}"${current.get(`${domain}|${trait}`) === n ? " selected" : ""}>${n}</option>`).join("")}
      </select></label>`).join("")}
    </fieldset>`).join("");
}

async function loadSkillsRecord() {
  const studentId = document.getElementById("skillsStudent").value;
  const sessionId = document.getElementById("skillsSession").value;
  const message = document.getElementById("skillsMessage");
  const traits = myAssignments.traits && Object.keys(myAssignments.traits).length ? myAssignments.traits : null;
  if (!studentId || !sessionId) {
    if (traits) buildSkillsGrid(traits);
    document.getElementById("skillsStrengths").value = "";
    return;
  }
  try {
    const data = await profileFetch(`/api/dashboard/skills?student_id=${encodeURIComponent(studentId)}&session_id=${encodeURIComponent(sessionId)}`);
    myAssignments.traits = data.traits;
    buildSkillsGrid(data.traits, data.ratings);
    document.getElementById("skillsStrengths").value = data.strengths || "";
    message.textContent = "";
  } catch (err) {
    message.textContent = `Could not load skills record: ${err.message}`;
  }
}

document.getElementById("skillsClass").addEventListener("change", () => { refreshSkillsSelects(); loadSkillsRecord(); });
document.getElementById("skillsStudent").addEventListener("change", loadSkillsRecord);
document.getElementById("skillsSession").addEventListener("change", loadSkillsRecord);
document.getElementById("skillsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = document.getElementById("skillsMessage");
  const ratings = {};
  document.querySelectorAll("#skillsGrid select").forEach((select) => {
    if (!select.value) return;
    (ratings[select.dataset.domain] ||= {})[select.dataset.trait] = Number(select.value);
  });
  try {
    await profileFetch("/api/dashboard/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: Number(document.getElementById("skillsStudent").value),
        session_id: Number(document.getElementById("skillsSession").value),
        ratings,
        strengths: document.getElementById("skillsStrengths").value,
      }),
    });
    message.textContent = "Skills record saved.";
  } catch (err) {
    message.textContent = `Could not save: ${err.message}`;
  }
});

function refreshAcademicSelects() {
  const termFilter = document.getElementById("academicTermFilter");
  const previousTerm = termFilter.value;
  termFilter.replaceChildren();
  termFilter.required = currentRole === "teacher";
  if (currentRole !== "teacher") termFilter.add(new Option("All terms", ""));
  for (const academicSession of academicData.sessions) {
    termFilter.add(new Option(`${academicSession.session_name} — ${academicSession.term}`, String(academicSession.id)));
  }
  const hasPrevious = [...termFilter.options].some((option) => option.value === previousTerm);
  if (hasPrevious) termFilter.value = previousTerm;
  else if (currentRole === "teacher") {
    const active = academicData.sessions.find((item) => item.is_current) || academicData.sessions[0];
    termFilter.value = active ? String(active.id) : "";
  }
  const selectedTerm = termFilter.value;
  populateAcademicSelect("assessmentClass", academicData.classes, (item) => `${item.level} ${item.name}${item.section ? ` ${item.section}` : ""}`, "Select class");
  populateAcademicSelect("questionClass", academicData.classes, (item) => `${item.level} ${item.name}${item.section ? ` ${item.section}` : ""}`, "Select class");
  populateAcademicSelect("assessmentSubject", academicData.subjects, (item) => `${item.name} (${item.code})`, "Select subject");
  populateAcademicSelect("questionSubject", academicData.subjects, (item) => `${item.name} (${item.code})`, "Select subject");
  populateAcademicSelect("assessmentSession", academicData.sessions, (item) => `${item.session_name} — ${item.term}`, "Select session");
  populateAcademicSelect("questionSession", academicData.sessions, (item) => `${item.session_name} — ${item.term}`, "Select session");
  populateAcademicSelect("assessmentStaff", academicData.staff, (item) => `${item.first_name} ${item.last_name} (${item.staff_code})`, "Select staff");
  populateAcademicSelect("questionStaff", academicData.staff, (item) => `${item.first_name} ${item.last_name} (${item.staff_code})`, "Select staff");
  // A teacher's records are always under their own name.
  if (currentRole === "teacher") {
    for (const id of ["assessmentStaff", "questionStaff"]) {
      const select = document.getElementById(id);
      if (select.options.length === 2) select.selectedIndex = 1;
    }
  }
  limitSubjectsToClass("assessmentClass", "assessmentSubject");
  limitSubjectsToClass("questionClass", "questionSubject");
  renderMyAssignments();
  refreshSkillsSelects();
  renderAcademicLists();
  if (typeof refreshResultsEntry === "function") refreshResultsEntry();
}

document.getElementById("academicTermFilter").addEventListener("change", () => {
  refreshAcademicSelects();
  loadSkillsRecord();
});
document.getElementById("assessmentClass").addEventListener("change", () => limitSubjectsToClass("assessmentClass", "assessmentSubject"));
document.getElementById("questionClass").addEventListener("change", () => limitSubjectsToClass("questionClass", "questionSubject"));

async function loadAcademics() {
  const routes = [
    ["classes", "/api/dashboard/classes", "classes"],
    ["sessions", "/api/dashboard/sessions", "sessions"],
    ["subjects", "/api/dashboard/subjects", "subjects"],
    ["students", "/api/dashboard/students", "students"],
    ["staff", "/api/dashboard/staff", "staff"],
    ["assessments", "/api/dashboard/assessments", "assessments"],
    ["gradingScale", "/api/dashboard/grading-scale", "grading_scale"],
    ...(["owner", "admin"].includes(currentRole) ? [["questions", "/api/dashboard/questions", "questions"]] : []),
  ];
  try {
    myAssignments = { ...myAssignments, ...(await profileFetch("/api/dashboard/my-assignments")) };
  } catch (err) {
    myAssignments = { unrestricted: currentRole !== "teacher", assignments: [], traits: myAssignments.traits };
  }
  const results = await Promise.allSettled(routes.map(([, url]) => profileFetch(url)));
  const failures = [];
  results.forEach((result, index) => {
    const [key, , responseKey] = routes[index];
    if (result.status === "fulfilled") academicData[key] = result.value[responseKey] || [];
    else failures.push(`${key}: ${result.reason.message}`);
  });
  if (["owner", "admin"].includes(currentRole) && academicData.gradingScale) renderGradingScale(academicData.gradingScale);
  refreshAcademicSelects();
  document.getElementById("academicsLoadMessage").textContent = failures.length
    ? `Some academic data could not be loaded: ${failures.join("; ")}`
    : "";
}

function appendGradingBand(band = {}) {
  const row = document.getElementById("gradingBandsBody").insertRow();
  const minimumCell = row.insertCell();
  const minimum = document.createElement("input");
  minimum.type = "number";
  minimum.min = "0";
  minimum.max = "100";
  minimum.step = "1";
  minimum.required = true;
  minimum.value = band.minimum_percentage ?? "";
  minimum.setAttribute("aria-label", "Minimum percentage");
  minimumCell.append(minimum);
  const gradeCell = row.insertCell();
  const grade = document.createElement("input");
  grade.maxLength = 12;
  grade.required = true;
  grade.value = band.grade || "";
  grade.setAttribute("aria-label", "Grade");
  gradeCell.append(grade);
  const commentCell = row.insertCell();
  const comment = document.createElement("input");
  comment.maxLength = 160;
  comment.required = true;
  comment.value = band.comment || "";
  comment.setAttribute("aria-label", "Suggested comment");
  commentCell.append(comment);
  const actionCell = row.insertCell();
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "secondary small";
  remove.textContent = "Remove";
  remove.addEventListener("click", () => row.remove());
  actionCell.append(remove);
}

function renderGradingScale(scale) {
  document.getElementById("gradingMode").value = scale.mode;
  const body = document.getElementById("gradingBandsBody");
  body.replaceChildren();
  scale.bands.forEach(appendGradingBand);
  document.getElementById("gradingBandsEditor").classList.toggle("hidden", scale.mode !== "custom");
}

document.getElementById("gradingMode").addEventListener("change", (event) => {
  const editor = document.getElementById("gradingBandsEditor");
  const body = document.getElementById("gradingBandsBody");
  if (event.currentTarget.value === "custom" && !body.children.length && academicData.gradingScale) {
    academicData.gradingScale.bands.forEach(appendGradingBand);
  }
  editor.classList.toggle("hidden", event.currentTarget.value !== "custom");
});
document.getElementById("addGradingBand").addEventListener("click", () => appendGradingBand());
document.getElementById("gradingScaleForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = document.getElementById("gradingScaleMessage");
  const mode = document.getElementById("gradingMode").value;
  const body = { mode };
  if (mode === "custom") {
    body.bands = [...document.getElementById("gradingBandsBody").rows].map((row) => ({
      minimum_percentage: Number(row.cells[0].querySelector("input").value),
      grade: row.cells[1].querySelector("input").value.trim(),
      comment: row.cells[2].querySelector("input").value.trim(),
    }));
  }
  try {
    const response = await adminFetch("/api/dashboard/grading-scale", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    academicData.gradingScale = result.grading_scale;
    renderGradingScale(result.grading_scale);
    message.textContent = "Grading scale saved.";
  } catch (err) {
    message.textContent = `Could not save grading scale: ${err.message}`;
  }
});

function setReportRows(id, rows, columns, emptyMessage) {
  const tbody = document.getElementById(id);
  tbody.innerHTML = rows.length
    ? rows.map((row) => `<tr>${columns.map((column) => `<td>${escapeHtml(column(row))}</td>`).join("")}</tr>`).join("")
    : `<tr><td colspan="${columns.length}" class="muted">${emptyMessage}</td></tr>`;
}

function renderOverviewReport(report) {
  document.getElementById("reportStudentsKpi").textContent = report.students.total;
  document.getElementById("reportStudentsMeta").textContent = `${report.students.active} active`;
  document.getElementById("reportPaymentsKpi").textContent = report.payments.ticket_count;
  document.getElementById("reportPaymentsMeta").textContent = report.payments.total_amount_by_currency.length
    ? report.payments.total_amount_by_currency.map((item) => `${item.currency} ${item.amount}`).join(" · ")
    : "No payments in this range";
  document.getElementById("reportLedgerKpi").textContent = report.ledger.entry_count;
  document.getElementById("reportLedgerMeta").textContent = report.ledger.total_amount_by_currency.length
    ? report.ledger.total_amount_by_currency.map((item) => `${item.currency} ${item.amount}`).join(" · ")
    : "No ledger entries in this range";
  document.getElementById("reportStoreKpi").textContent = report.store.issuance_count;
  document.getElementById("reportStoreMeta").textContent = `${report.store.quantity_issued_in_period} quantity issued in date range`;
  document.getElementById("reportReceiptsKpi").textContent = report.receipts.dispatch_count;
  document.getElementById("reportReceiptsMeta").textContent =
    `${report.receipts.dry_run_count} dry-run · ${report.receipts.provider_attempt_count} provider attempts`;
  document.getElementById("reportScoresKpi").textContent = report.academics.recorded_score_count;
  document.getElementById("reportScoresMeta").textContent =
    `${report.academics.average_score_percentage}% average · ${report.academics.weighted_score_percentage}% weighted`;

  setReportRows("reportClassBody", report.students.by_class, [
    (row) => [row.level, row.name, row.section].filter(Boolean).join(" "),
    (row) => row.total,
    (row) => row.active,
  ], "No classes or students found.");
  setReportRows("reportStaffBody", report.staff.by_role, [
    (row) => row.role,
    (row) => row.total,
    (row) => row.active,
  ], "No staff found.");
  setReportRows("reportPaymentBody", report.payments.total_amount_by_currency, [
    (row) => row.currency,
    (row) => row.count,
    (row) => row.amount,
  ], "No payment tickets found.");
  document.getElementById("reportPaymentStatuses").textContent =
    `Ticket statuses: ${Object.entries(report.payments.by_status).map(([status, count]) => `${status}: ${count}`).join(" · ") || "none"}`;
  setReportRows("reportLedgerBody", report.ledger.total_amount_by_currency, [
    (row) => row.currency,
    (row) => row.count,
    (row) => row.amount,
  ], "No ledger entries found.");
  document.getElementById("reportStoreSummary").textContent =
    `${report.store.ledger_item_count} ledger items · ${report.store.quantity_sold} quantity sold · ${report.store.quantity_issued_for_filtered_items} issued against filtered items`;
  setReportRows("reportStoreStatusBody", Object.entries(report.store.ledger_items_by_status).map(([status, count]) => ({ status, count })), [
    (row) => row.status,
    (row) => row.count,
  ], "No store items found.");
  document.getElementById("reportReceiptSummary").textContent =
    `By channel: ${Object.entries(report.receipts.by_channel).map(([channel, count]) => `${channel}: ${count}`).join(" · ") || "none"}`;
  setReportRows("reportReceiptBody", Object.entries(report.receipts.by_status).map(([status, count]) => ({ status, count })), [
    (row) => row.status,
    (row) => row.count,
  ], "No receipt dispatches found.");
  setReportRows("reportAcademicBody", [
    { metric: "Subjects", value: report.academics.subject_count },
    { metric: "Assessments", value: report.academics.assessment_count },
    { metric: "Recorded scores", value: report.academics.recorded_score_count },
    { metric: "Average score", value: `${report.academics.average_score_percentage}%` },
    { metric: "Weighted score", value: `${report.academics.weighted_score_percentage}%` },
    { metric: "Scores / possible", value: `${report.academics.total_score} / ${report.academics.total_possible_score}` },
  ], [
    (row) => row.metric,
    (row) => row.value,
  ], "No academic records found.");
}

function renderReconciliationReport(report) {
  document.getElementById("reconciliationTotal").textContent = `${report.summary.total} flag(s)`;
  const sections = [
    {
      title: "Payment tickets without receipt dispatches",
      rows: report.flags.tickets_missing_receipt_dispatches,
      describe: (row) => `${row.payment_reference} · ${row.status} · ${new Date(row.created_at).toLocaleDateString()}`,
    },
    {
      title: "Ledger entries missing student or recorder links",
      rows: report.flags.ledger_rows_missing_links,
      describe: (row) => `Entry ${row.id} · ${row.payment_reference} · missing ${[
        row.student_id === null ? "student" : "",
        row.recorded_by_staff_id === null ? "staff recorder" : "",
      ].filter(Boolean).join(" and ")}`,
    },
    {
      title: "Store issuances missing student or recorder links",
      rows: report.flags.store_issuance_rows_missing_links,
      describe: (row) => `Issuance ${row.id} · ${row.item_name} · missing ${[
        row.student_id === null ? "student" : "",
        row.recorded_by_staff_id === null ? "staff recorder" : "",
      ].filter(Boolean).join(" and ")}`,
    },
    {
      title: "Active students missing scores for current-session assessments",
      rows: report.flags.students_missing_active_assessment_scores,
      describe: (row) => `${row.admission_number} — ${row.first_name} ${row.last_name} · ${row.assessment_title} · ${row.session_name} ${row.term}`,
    },
  ];
  document.getElementById("reconciliationAlerts").innerHTML = sections.map((section) => `
    <article class="reconciliation-alert">
      <h3>${escapeHtml(section.title)} (${section.rows.length})</h3>
      ${section.rows.length
        ? `<ul>${section.rows.map((row) => `<li>${escapeHtml(section.describe(row))}</li>`).join("")}</ul>`
        : `<p class="reconciliation-alert-empty">No flags found.</p>`}
    </article>`).join("");
}

function currentReportQuery() {
  const params = new URLSearchParams();
  for (const [key, id] of [["session_id", "reportSessionSelect"], ["from", "reportFrom"], ["to", "reportTo"]]) {
    const value = document.getElementById(id).value;
    if (value) params.set(key, value);
  }
  return params;
}

async function loadReports() {
  const message = document.getElementById("reportsMessage");
  const params = currentReportQuery();
  const query = params.toString() ? `?${params.toString()}` : "";
  try {
    const [sessionsData, overview, reconciliation] = await Promise.all([
      profileFetch("/api/dashboard/sessions"),
      profileFetch(`/api/dashboard/overview${query}`),
      profileFetch("/api/dashboard/reconciliation"),
    ]);
    const sessionSelect = document.getElementById("reportSessionSelect");
    const selectedSession = sessionSelect.value;
    sessionSelect.replaceChildren(new Option("All sessions", ""));
    for (const session of sessionsData.sessions || []) {
      sessionSelect.add(new Option(`${session.session_name} — ${session.term}`, String(session.id)));
    }
    if ([...sessionSelect.options].some((option) => option.value === selectedSession)) {
      sessionSelect.value = selectedSession;
    }
    renderOverviewReport(overview);
    renderReconciliationReport(reconciliation);
    message.textContent = "";
  } catch (err) {
    message.textContent = `Could not load reports: ${err.message}`;
  }
}

async function downloadReportCsv(endpoint, filename, params) {
  const message = document.getElementById("reportsMessage");
  const search = params && params.toString() ? `?${params.toString()}&format=csv` : "?format=csv";
  try {
    const response = await adminFetch(`${endpoint}${search}`);
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `HTTP ${response.status}`);
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    message.textContent = `${filename} downloaded.`;
  } catch (err) {
    message.textContent = `Could not export report: ${err.message}`;
  }
}

document.getElementById("reportFilters").addEventListener("submit", async (event) => {
  event.preventDefault();
  await loadReports();
});
document.getElementById("exportOverviewBtn").addEventListener("click", () => {
  downloadReportCsv("/api/dashboard/overview", "edubase-overview.csv", currentReportQuery());
});
document.getElementById("exportReconciliationBtn").addEventListener("click", () => {
  downloadReportCsv("/api/dashboard/reconciliation", "edubase-reconciliation.csv");
});
document.getElementById("printReportsBtn").addEventListener("click", () => {
  document.body.classList.add("printing-report");
  window.addEventListener("afterprint", () => document.body.classList.remove("printing-report"), { once: true });
  window.print();
});

async function submitAcademicForm(form, endpoint, messageId, successMessage, refresh = loadAcademics) {
  const message = document.getElementById(messageId);
  const body = Object.fromEntries(new FormData(form).entries());
  for (const key of ["class_id", "subject_id", "session_id", "created_by_staff_id"]) {
    if (body[key]) body[key] = Number(body[key]);
  }
  if (body.max_score !== undefined) body.max_score = Number(body.max_score);
  if (body.is_current !== undefined) body.is_current = true;
  else if (form.id === "sessionForm") body.is_current = false;
  if (form.id === "questionForm") {
    const optionsText = body.options_json.trim();
    try {
      body.options_json = optionsText ? JSON.parse(optionsText) : [];
    } catch {
      message.textContent = "Options must be valid JSON.";
      return;
    }
  }
  try {
    await profileFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    form.reset();
    message.textContent = successMessage;
    await refresh();
  } catch (err) {
    message.textContent = `Could not save record: ${err.message}`;
  }
}

document.getElementById("subjectForm").addEventListener("submit", (event) => {
  event.preventDefault();
  submitAcademicForm(event.currentTarget, "/api/dashboard/subjects", "subjectMessage", "Subject added.");
});
document.getElementById("sessionForm").addEventListener("submit", (event) => {
  event.preventDefault();
  submitAcademicForm(event.currentTarget, "/api/dashboard/sessions", "sessionMessage", "Academic session added.");
});
document.getElementById("assessmentForm").addEventListener("submit", (event) => {
  event.preventDefault();
  submitAcademicForm(event.currentTarget, "/api/dashboard/assessments", "assessmentMessage", "Assessment created.");
});
document.getElementById("questionForm").addEventListener("submit", (event) => {
  event.preventDefault();
  submitAcademicForm(event.currentTarget, "/api/dashboard/questions", "questionMessage", "Question added.");
});
document.querySelectorAll(".dashboard-tab").forEach((button) => {
  button.addEventListener("click", () => navigateTo(dashboardPathFor(dashboardSectionForView(button.dataset.view))));
});

const PAGE_EDITOR_CONFIGS = [
  {
    formId: "signInForm",
    messageId: "signInMessage",
    endpoint: "/api/dashboard/sign-in-page",
    fields: ["title", "tagline", "logo_url", "primary_color", "background_color", "text_color", "font_family", "footer_note"],
    savedMessage: "Saved. Open the sign-in page to see the change.",
  },
  {
    formId: "homePageForm",
    messageId: "homePageMessage",
    endpoint: "/api/dashboard/home-page",
    fields: ["title", "tagline", "intro_text", "logo_url", "primary_color", "background_color", "text_color", "font_family", "footer_note"],
    savedMessage: "Saved. Open the public homepage to see the change.",
  },
  {
    formId: "portalPageForm",
    messageId: "portalPageMessage",
    endpoint: "/api/dashboard/portal-page",
    fields: ["title", "tagline", "logo_url", "primary_color", "background_color", "text_color", "font_family", "footer_note"],
    savedMessage: "Saved. Refresh the portal to see the change.",
  },
];

const schoolPageUrl = (suffix = "") => {
  const slug = session && session.school ? session.school : "default";
  return `/school/${encodeURIComponent(slug)}${suffix}`;
};

async function loadSignInPage() {
  document.getElementById("signInPreview").href = schoolPageUrl();
  document.getElementById("homePagePreview").href = schoolPageUrl("/home");
  await Promise.all(PAGE_EDITOR_CONFIGS.map(async (config) => {
    const message = document.getElementById(config.messageId);
    const form = document.getElementById(config.formId);
    try {
      const response = await adminFetch(config.endpoint);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      for (const field of config.fields) form.elements[field].value = body.settings[field] ?? "";
      message.textContent = "";
    } catch (err) {
      message.textContent = `Could not load: ${err.message}`;
    }
  }));
}

for (const config of PAGE_EDITOR_CONFIGS) {
  document.getElementById(config.formId).addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const message = document.getElementById(config.messageId);
    const body = Object.fromEntries(config.fields.map((field) => [field, form.elements[field].value.trim()]));
    try {
      const response = await adminFetch(config.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      message.textContent = config.savedMessage;
    } catch (err) {
      message.textContent = `Could not save: ${err.message}`;
    }
  });
}

async function loadPortalBranding() {
  const response = await adminFetch("/api/dashboard/portal-page");
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  const settings = body.settings;
  const title = settings.title || settings.name || "EDUBASE";
  document.title = `${title} — EDUBASE`;
  document.getElementById("portalTitle").textContent = title;
  document.getElementById("portalTagline").textContent = settings.tagline || "";
  document.getElementById("portalTagline").classList.toggle("hidden", !settings.tagline);
  window.applySchoolBranding(settings);
  const footer = document.getElementById("portalFooter");
  footer.textContent = settings.footer_note || "";
  footer.classList.toggle("hidden", !settings.footer_note);

  const logo = document.getElementById("portalLogo");
  const mark = document.getElementById("portalBrandMark");
  if (settings.logo_url) {
    logo.alt = title;
    logo.src = settings.logo_url;
    logo.onload = () => {
      logo.classList.remove("hidden");
      mark.classList.add("hidden");
    };
    logo.onerror = () => {
      logo.classList.add("hidden");
      mark.classList.remove("hidden");
    };
  }
}

async function loadSchoolPortal() {
  const message = document.getElementById("receiptActionMessage");
  try {
    await loadPortalBranding();
  } catch (err) {
    message.textContent = `Could not load school branding: ${err.message}`;
  }
}

async function passportPhotoDataUrl(form) {
  const file = form.elements.passport_photo?.files?.[0];
  if (!file) return null;
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("Passport photo must be JPG, PNG or WebP.");
  if (file.size > 2 * 1024 * 1024) throw new Error("Passport photo must be no larger than 2 MB.");
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read the passport photo."));
    reader.readAsDataURL(file);
  });
}

document.getElementById("profileEditClose").addEventListener("click", () => {
  document.getElementById("profileEditDialog").close();
});

document.getElementById("studentForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const message = document.getElementById("studentMessage");
  const body = Object.fromEntries(new FormData(form).entries());
  body.current_class_id = body.current_class_id || null;
  try {
    const photo = await passportPhotoDataUrl(form);
    delete body.passport_photo;
    if (photo) body.passport_photo_url = photo;
    await profileFetch("/api/dashboard/students", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    form.reset();
    message.textContent = "Student profile added.";
    await loadStudents();
  } catch (err) {
    message.textContent = `Could not add student: ${err.message}`;
  }
});

document.getElementById("classForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const message = document.getElementById("classMessage");
  const body = Object.fromEntries(new FormData(form).entries());
  try {
    await profileFetch("/api/dashboard/classes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    form.reset();
    message.textContent = "Class added.";
    await Promise.all([loadClasses(), loadStudents()]);
  } catch (err) {
    message.textContent = `Could not add class: ${err.message}`;
  }
});

document.getElementById("staffForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const message = document.getElementById("staffMessage");
  const body = Object.fromEntries(new FormData(form).entries());
  const isTeacher = form.elements.role.value === "teacher";
  body.class_ids = isTeacher
    ? [...document.getElementById("teacherClassAssignments").selectedOptions].map((option) => Number(option.value))
    : [];
  try {
    const photo = await passportPhotoDataUrl(form);
    delete body.passport_photo;
    if (photo) body.passport_photo_url = photo;
    await profileFetch("/api/dashboard/staff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    form.reset();
    message.textContent = "Staff profile added.";
    await loadStaff();
  } catch (err) {
    message.textContent = `Could not add staff: ${err.message}`;
  }
});

document.querySelector('#staffForm select[name="role"]').addEventListener("change", (event) => {
  const isTeacher = event.currentTarget.value === "teacher";
  document.getElementById("teacherClassAssignmentField").classList.toggle("hidden", !isTeacher);
  document.getElementById("teacherClassAssignmentHelp").classList.toggle("hidden", !isTeacher);
  if (!isTeacher) document.getElementById("teacherClassAssignments").selectedIndex = -1;
});

document.getElementById("studentSearch").addEventListener("input", loadStudents);
document.getElementById("staffSearch").addEventListener("input", loadStaff);
document.getElementById("refreshBtn").addEventListener("click", () => {
  loadTickets();
  const activeView = document.querySelector(".dashboard-tab.active")?.dataset.view;
  if (activeView === "reportsView") loadReports();
  else if (activeView === "academicsView") loadAcademics();
});
document.getElementById("searchInput").addEventListener("input", render);
document.getElementById("closeModalBtn").addEventListener("click", closeReceiptModal);
document.getElementById("addItemBtn").addEventListener("click", () => {
  document.getElementById("itemsList").appendChild(createItemRow());
});

document.getElementById("receiptForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await collectAndSaveForm();
  await loadTickets();
  closeReceiptModal();
});

document.getElementById("printBtn").addEventListener("click", async () => {
  const form = document.getElementById("receiptForm");
  if (!form.reportValidity()) return;
  const ref = activeRef;
  const details = await collectAndSaveForm();
  await loadTickets();
  if (ref) printReceipt(ref, details);
});


async function readDashboardEvents() {
  if (currentRole === "teacher") return new Promise(() => {});
  const response = await adminFetch("/api/dashboard/events");
  if (!response.ok || !response.body) {
    throw new Error(`Dashboard events returned HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop() || "";
    if (frames.some((frame) => frame.split(/\r?\n/).some((line) => line.startsWith("data:")))) {
      loadTickets();
      loadDeliveryStatus();
    }
  }
  throw new Error("Dashboard event stream closed");
}

function startDashboardPolling() {
  if (dashboardPollingTimer) return;
  dashboardPollingTimer = window.setInterval(() => {
    loadTickets();
    loadDeliveryStatus();
  }, 10000);
}

function stopDashboardPolling() {
  if (!dashboardPollingTimer) return;
  window.clearInterval(dashboardPollingTimer);
  dashboardPollingTimer = null;
}

async function keepDashboardEventsConnected() {
  let retryDelay = 1000;
  while (true) {
    try {
      stopDashboardPolling();
      await readDashboardEvents();
    } catch (err) {
      startDashboardPolling();
      await new Promise((resolve) => window.setTimeout(resolve, retryDelay));
      retryDelay = Math.min(retryDelay * 2, 10000);
    }
  }
}

async function startDashboard() {
  if (!session || !session.token || session.area !== "school") return goToSignIn();
  try {
    const response = await fetch("/api/auth/me", { headers: { "x-session-token": session.token, ...(session.school ? { "x-school-slug": session.school } : {}) } });
    if (response.status === 401 || response.status === 403 || response.status === 404) return goToSignIn();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    applyRole((await response.json()).actor);
  } catch (err) {
    document.body.classList.remove("locked");
    document.getElementById("receiptActionMessage").textContent = "Could not reach the server. Refresh to try again.";
    return;
  }
  document.body.classList.remove("locked");
  await loadSchoolPortal();
  loadTickets();
  loadDeliveryStatus();
  keepDashboardEventsConnected();
}

startDashboard();