const SESSION_KEY = "edubase.session";
const $ = (id) => document.getElementById(id);
let session = null;
try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch {}
const schoolId = new URLSearchParams(window.location.search).get("id");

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

let school = null;
let domain = "";
let linkStyle = "path";

// The sign-in link for a school: /school/<slug> now, or its own subdomain once SCHOOL_LINK_STYLE is set.
function signInUrl(item) {
  const port = window.location.port ? `:${window.location.port}` : "";
  if (linkStyle === "subdomain" && domain) return `${window.location.protocol}//${item.slug}.${domain}${port}/`;
  return `${window.location.origin}/school/${encodeURIComponent(item.slug)}`;
}

function schoolHomeUrl(item) {
  const port = window.location.port ? `:${window.location.port}` : "";
  const origin = linkStyle === "subdomain" && domain
    ? `${window.location.protocol}//${item.slug}.${domain}${port}`
    : window.location.origin;
  return `${origin}/school/${encodeURIComponent(item.slug)}/home`;
}

function cell(row, text) {
  const td = row.insertCell();
  td.textContent = text;
  return td;
}

async function attempt(work, messageId = "pageMessage") {
  $(messageId).textContent = "";
  try { await work(); } catch (err) { $(messageId).textContent = err.message; }
}

// Checks the two typed passwords match before anything is sent.
function passwordsFrom(form) {
  const data = Object.fromEntries(new FormData(form));
  if (data.password !== data.password_confirm) throw new Error("The two passwords do not match.");
  return data.password;
}

async function loadSchool() {
  const result = await call("/platform/schools");
  domain = result.base_domain || "";
  linkStyle = result.link_style || "path";
  school = (result.schools || []).find((s) => String(s.id) === String(schoolId));
  if (!school) throw new Error("School not found. Go back to the schools list.");
  $("schoolHeading").textContent = school.name;
  document.title = `EDUBASE — ${school.name}`;
  const link = document.createElement("a");
  link.href = signInUrl(school);
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = signInUrl(school);
  $("schoolAddress").replaceChildren(link);
  const homeLink = document.createElement("a");
  homeLink.href = schoolHomeUrl(school);
  homeLink.target = "_blank";
  homeLink.rel = "noopener";
  homeLink.textContent = schoolHomeUrl(school);
  $("schoolHomeAddress").replaceChildren(homeLink);
  $("schoolWebhook").textContent = school.has_webhook_secret ? "Set" : "Not set";
}

async function loadStaff() {
  const { staff } = await call(`/platform/schools/${encodeURIComponent(schoolId)}/staff`);
  const body = $("staffBody");
  body.replaceChildren();
  const select = $("passwordStaff");
  select.replaceChildren(new Option("Select a person", ""));
  const loginSelect = $("loginStaff");
  loginSelect.replaceChildren(new Option("Select a person", ""));
  if (!staff.length) body.insertRow().insertCell().textContent = "No staff yet.";
  for (const person of staff) {
    const name = `${person.first_name} ${person.last_name}`;
    const row = body.insertRow();
    cell(row, name);
    cell(row, person.role);
    cell(row, person.staff_code);
    cell(row, person.has_login ? "Has a password" : "No password yet");
    if (person.status === "active") {
      select.add(new Option(`${name} (${person.staff_code})`, String(person.id)));
      loginSelect.add(new Option(`${name} (${person.staff_code})`, String(person.id)));
    }
  }
}

$("staffForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  attempt(async () => {
    const password = passwordsFrom(form);
    const data = Object.fromEntries(new FormData(form));
    await call(`/platform/schools/${encodeURIComponent(schoolId)}/staff`, {
      first_name: data.first_name, last_name: data.last_name, role: data.role,
      staff_code: data.staff_code, password,
    });
    form.reset();
    $("staffMessage").textContent = "Staff added. Give them their staff code and the password you chose.";
    await loadStaff();
  }, "staffMessage");
});

$("passwordForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  attempt(async () => {
    const password = passwordsFrom(form);
    const staffId = form.elements.staff_id.value;
    if (!staffId) throw new Error("Choose the person first.");
    await call(`/platform/schools/${encodeURIComponent(schoolId)}/staff/${encodeURIComponent(staffId)}/password`, { password });
    form.reset();
    $("passwordMessage").textContent = "Password saved. Their old password and sessions stop working.";
    await loadStaff();
  }, "passwordMessage");
});

$("loginCodeForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  attempt(async () => {
    const staffId = form.elements.staff_id.value;
    if (!staffId) throw new Error("Choose the person first.");
    const code = form.elements.staff_code.value.trim();
    const result = await call(`/platform/schools/${encodeURIComponent(schoolId)}/staff/${encodeURIComponent(staffId)}/login`, { staff_code: code });
    form.reset();
    $("loginCodeMessage").textContent = `Login code saved as ${result.staff_code}. Their old sessions stop working.`;
    await loadStaff();
  }, "loginCodeMessage");
});

$("setWebhook").addEventListener("click", () => attempt(async () => {
  const secret = window.prompt(`Webhook secret from ${school.name}'s payment provider:`);
  if (!secret) return;
  await call(`/platform/schools/${encodeURIComponent(schoolId)}/webhook-secret`, { webhook_secret: secret });
  $("pageMessage").textContent = "Webhook secret saved.";
  await loadSchool();
}));

$("signOutBtn").addEventListener("click", async () => {
  if (session) await fetch("/api/auth/logout", { method: "POST", headers: { "x-session-token": session.token } }).catch(() => {});
  goToSignIn();
});

(async () => {
  if (!session || session.area !== "platform" || !schoolId) return goToSignIn();
  try {
    const response = await fetch("/platform/me", { headers: { "x-session-token": session.token } });
    if (!response.ok) return goToSignIn();
  } catch {
    $("pageMessage").textContent = "Could not reach the server. Refresh to try again.";
  }
  document.body.classList.remove("locked");
  attempt(async () => { await loadSchool(); await loadStaff(); });
})();
