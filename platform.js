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
let linkStyle = "path";

// The sign-in link for a school: /school/<slug> now, or its own subdomain once SCHOOL_LINK_STYLE is set.
function signInUrl(school) {
  const port = window.location.port ? `:${window.location.port}` : "";
  if (school.slug === "default") return `${window.location.origin}/school/default`;
  if (linkStyle === "subdomain" && domain) return `${window.location.protocol}//${school.slug}.${domain}${port}/`;
  return `${window.location.origin}/school/${school.slug}`;
}

async function attempt(work, messageId = "platformMessage") {
  $(messageId).textContent = "";
  try { await work(); } catch (err) { $(messageId).textContent = err.message; }
}

function cell(row, text) {
  const td = row.insertCell();
  td.textContent = text;
  return td;
}

async function load() {
  const result = await call("/platform/schools");
  if (!result.schools) return;
  domain = result.base_domain || "";
  linkStyle = result.link_style || "path";
  $("schoolsBody").replaceChildren();
  for (const school of result.schools) {
    const row = $("schoolsBody").insertRow();
    const name = cell(row, "");
    const link = document.createElement("a");
    link.href = `/platform/school?id=${encodeURIComponent(school.id)}`;
    link.textContent = school.name;
    name.replaceChildren(link);
    const address = cell(row, "");
    const sign = document.createElement("a");
    sign.href = signInUrl(school);
    sign.target = "_blank";
    sign.rel = "noopener";
    sign.textContent = signInUrl(school);
    address.replaceChildren(sign);
    cell(row, school.has_admin_key ? "Set" : "Not set");
    cell(row, school.has_webhook_secret ? "Set" : "Not set");
    const actions = row.insertCell();
    const open = document.createElement("a");
    open.href = link.href;
    open.className = "button secondary small";
    open.textContent = "Open";
    actions.append(open);
  }
}

function showAdminKey(schoolName, key) {
  $("adminKeyPanel").classList.remove("hidden");
  $("adminKeyLine").textContent = `Admin key for ${schoolName}: ${key}`;
  $("adminKeyPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}

$("clearAdminKey").addEventListener("click", () => {
  $("adminKeyLine").textContent = "";
  $("adminKeyPanel").classList.add("hidden");
});

$("signOutBtn").addEventListener("click", async () => {
  if (session) await fetch("/api/auth/logout", { method: "POST", headers: { "x-session-token": session.token } }).catch(() => {});
  goToSignIn();
});

$("schoolForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  attempt(async () => {
    const f = Object.fromEntries(new FormData(form));
    if (f.owner_password !== f.owner_password_confirm) throw new Error("The two owner passwords do not match.");
    const made = await call("/platform/schools", {
      name: f.name, slug: f.slug, webhook_secret: f.webhook_secret,
      owner: {
        first_name: f.owner_first_name, last_name: f.owner_last_name, email: f.owner_email,
        staff_code: f.owner_staff_code, password: f.owner_password,
      },
    });
    form.reset();
    $("platformMessage").textContent = `School added. Send this sign-in link to the owner and staff: ${signInUrl(made.school)}`;
    showAdminKey(made.school.name, made.admin_key);
    await load();
  });
});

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
