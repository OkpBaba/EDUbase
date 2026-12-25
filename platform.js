const SESSION_KEY = "edubase.session";
const $ = (id) => document.getElementById(id);
let session = null;
try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch {}

function goToSignIn() {
  try { sessionStorage.removeItem(SESSION_KEY); } catch {}
  window.location.replace("/");
  return new Promise(() => {});
}

async function call(url, body) {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-session-token": session ? session.token : "", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401 || response.status === 403) return goToSignIn();
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

let domain = "";
let selected = null;
let sheet = [];

function signInAddress(school) {
  return domain && school.slug !== "default" ? `https://${school.slug}.${domain}/` : `${window.location.origin}/`;
}

// Everything on the sheet is typed text, never HTML.
function showCredentials({ school, adminKey, logins }) {
  $("credentialsPanel").classList.remove("hidden");
  $("adminKeyLine").textContent = adminKey ? `Admin key for ${school.name}: ${adminKey}` : "";
  for (const login of logins) {
    sheet.push({ school: school.name, address: signInAddress(school), name: `${login.first_name} ${login.last_name}`,
      role: login.role, code: login.staff_code, password: login.password });
  }
  const body = $("credentialsBody");
  body.replaceChildren();
  for (const row of sheet) {
    const tr = body.insertRow();
    cell(tr, `${row.name} (${row.school})`);
    cell(tr, row.role);
    cell(tr, row.code);
    cell(tr, row.password).className = "mono";
  }
  $("credentialsPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}

// A cell starting with = + - @ could run as a formula in a spreadsheet, so it is marked as plain text.
const csvCell = (value) => `"${(/^[=+\-@\t\r]/.test(value) ? "'" : "") + String(value).replace(/"/g, '""')}"`;

$("downloadCredentials").addEventListener("click", () => {
  const header = ["School", "Sign-in address", "Name", "Role", "Staff code", "Password"];
  const lines = [header, ...sheet.map((r) => [r.school, r.address, r.name, r.role, r.code, r.password])];
  const blob = new Blob([lines.map((l) => l.map(csvCell).join(",")).join("\r\n")], { type: "text/csv" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "edubase-new-logins.csv";
  link.click();
  URL.revokeObjectURL(link.href);
});

$("clearCredentials").addEventListener("click", () => {
  sheet = [];
  $("credentialsBody").replaceChildren();
  $("adminKeyLine").textContent = "";
  $("credentialsPanel").classList.add("hidden");
});

async function attempt(work, messageId = "platformMessage") {
  $(messageId).textContent = "";
  try { await work(); } catch (err) { $(messageId).textContent = err.message; }
}

function cell(row, text) {
  const td = row.insertCell();
  td.textContent = text;
  return td;
}

function action(parent, label, work, messageId) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary small";
  button.textContent = label;
  button.addEventListener("click", () => attempt(work, messageId));
  parent.append(button, " ");
}

async function loadStaff() {
  const { staff } = await call(`/platform/schools/${selected.id}/staff`);
  $("staffTitle").textContent = `Staff at ${selected.name}`;
  $("staffPanel").classList.remove("hidden");
  const body = $("staffBody");
  body.replaceChildren();
  if (!staff.length) body.insertRow().insertCell().textContent = "No staff yet.";
  for (const person of staff) {
    const row = body.insertRow();
    cell(row, `${person.first_name} ${person.last_name}`);
    cell(row, person.role);
    cell(row, person.staff_code);
    cell(row, person.has_login ? "Has login" : "No login yet");
    const actions = row.insertCell();
    if (person.status === "active") {
      action(actions, person.has_login ? "New password" : "Make login", async () => {
        if (person.has_login && !window.confirm(`Replace ${person.first_name}'s password? Their old one stops working.`)) return;
        const { login } = await call(`/platform/schools/${selected.id}/staff/${person.id}/password`, {});
        showCredentials({ school: selected, logins: [login] });
        await loadStaff();
      }, "staffMessage");
    }
  }
}

async function load() {
  const result = await call("/platform/schools");
  if (!result.schools) return;
  domain = result.base_domain || "";
  $("schoolsBody").replaceChildren();
  for (const school of result.schools) {
    const row = $("schoolsBody").insertRow();
    cell(row, school.name);
    cell(row, domain && school.slug !== "default" ? `${school.slug}.${domain}` : school.slug);
    cell(row, school.has_admin_key ? "Set" : "Not set");
    cell(row, school.has_webhook_secret ? "Set" : "Not set");
    const actions = row.insertCell();
    action(actions, "Staff", async () => { selected = school; await loadStaff(); $("staffPanel").scrollIntoView({ behavior: "smooth" }); });
    action(actions, "New admin key", async () => {
      if (!window.confirm(`Create a new key for ${school.name}? The old one stops working.`)) return;
      const made = await call(`/platform/schools/${school.id}/admin-key`, {});
      showCredentials({ school: made.school, adminKey: made.admin_key, logins: [] });
      await load();
    });
    action(actions, "Set webhook secret", async () => {
      const secret = window.prompt(`Webhook secret from ${school.name}'s payment provider:`);
      if (!secret) return;
      await call(`/platform/schools/${school.id}/webhook-secret`, { webhook_secret: secret });
      await load();
    });
  }
}

$("signOutBtn").addEventListener("click", async () => {
  if (session) await fetch("/api/auth/logout", { method: "POST", headers: { "x-session-token": session.token } }).catch(() => {});
  goToSignIn();
});

$("schoolForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  attempt(async () => {
    const f = Object.fromEntries(new FormData(form));
    const made = await call("/platform/schools", {
      name: f.name, slug: f.slug, webhook_secret: f.webhook_secret,
      owner: { first_name: f.owner_first_name, last_name: f.owner_last_name, email: f.owner_email },
    });
    showCredentials({ school: made.school, adminKey: made.admin_key, logins: made.owner_login ? [made.owner_login] : [] });
    form.reset();
    await load();
  });
});

$("staffForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  attempt(async () => {
    const { login } = await call(`/platform/schools/${selected.id}/staff`, Object.fromEntries(new FormData(form)));
    showCredentials({ school: selected, logins: [login] });
    form.reset();
    await loadStaff();
  }, "staffMessage");
});

$("bulkLogins").addEventListener("click", () => attempt(async () => {
  const { logins } = await call(`/platform/schools/${selected.id}/staff-logins`, {});
  if (!logins.length) { $("staffMessage").textContent = "Everyone here already has a login."; return; }
  showCredentials({ school: selected, logins });
  await loadStaff();
}, "staffMessage"));

(async () => {
  if (!session || session.area !== "platform") return goToSignIn();
  try {
    const response = await fetch("/platform/me", { headers: { "x-session-token": session.token } });
    if (!response.ok) return goToSignIn();
  } catch {
    $("platformMessage").textContent = "Could not reach the server. Refresh to try again.";
  }
  document.body.classList.remove("locked");
  attempt(load);
})();
