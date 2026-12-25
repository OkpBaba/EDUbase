const SESSION_KEY = "edubase.session";
const $ = (id) => document.getElementById(id);
const message = (text) => { $("loginMessage").textContent = text || ""; };

function saveSession(result) {
  // Per tab, and cleared when the tab closes. Only the short-lived session token is kept, never a password or key.
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: result.token, area: result.area, role: result.actor.role, name: result.actor.name }));
}

const destination = (area) => (area === "platform" ? "/platform" : "/dashboard");

function showTab(which) {
  const staff = which === "staff";
  $("staffForm").classList.toggle("hidden", !staff);
  $("keyForm").classList.toggle("hidden", staff);
  $("tabStaff").classList.toggle("active", staff);
  $("tabKey").classList.toggle("active", !staff);
  $("tabStaff").setAttribute("aria-selected", String(staff));
  $("tabKey").setAttribute("aria-selected", String(!staff));
  message("");
  $(staff ? "staffCode" : "adminKey").focus();
}
$("tabStaff").addEventListener("click", () => showTab("staff"));
$("tabKey").addEventListener("click", () => showTab("key"));

async function submit(event, url, body, failure) {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  message("");
  try {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(response.status === 404 ? "This address is not set up for a school." : response.status === 429 ? result.error : failure);
    }
    saveSession(result);
    window.location.replace(destination(result.area));
  } catch (err) {
    message(err.message === "Failed to fetch" ? "Could not reach the server. Check your connection." : err.message);
    button.disabled = false;
  }
}

$("staffForm").addEventListener("submit", (event) =>
  submit(event, "/api/auth/login", { staff_code: $("staffCode").value.trim(), password: $("staffPassword").value }, "Wrong staff code or password."));
$("keyForm").addEventListener("submit", (event) =>
  submit(event, "/api/auth/key-login", { key: $("adminKey").value }, "That key was not recognised."));

// Someone already signed in goes straight to their area.
(async () => {
  let session = null;
  try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch {}
  if (!session || !session.token) return;
  try {
    const response = await fetch(session.area === "platform" ? "/platform/me" : "/api/auth/me", { headers: { "x-session-token": session.token } });
    if (response.ok) return window.location.replace(destination(session.area));
  } catch {}
  sessionStorage.removeItem(SESSION_KEY);
})();
