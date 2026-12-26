const SESSION_KEY = "edubase.session";
const $ = (id) => document.getElementById(id);
// On /school/<slug> the school is named in the address; on a school's own subdomain, the host names it.
const schoolSlug = (location.pathname.match(/^\/school\/([a-z0-9-]+)\/?$/) || [])[1] || "";
const schoolHeaders = (slug) => (slug ? { "x-school-slug": slug } : {});
const message = (text) => { $("loginMessage").textContent = text || ""; };

function saveSession(result) {
  // Per tab, and cleared when the tab closes. Only the short-lived session token is kept, never a password or key.
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: result.token, area: result.area, role: result.actor.role, name: result.actor.name, school: schoolSlug }));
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
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...schoolHeaders(schoolSlug) }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(response.status === 404 ? "This address is not set up for a school." : result.error || failure);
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

// Each school's sign-in page: its own wording, logo and colours. Anything missing keeps the EDUBASE look.
async function applySchoolPage() {
  try {
    const response = await fetch("/api/school-page", { headers: schoolHeaders(schoolSlug) });
    if (!response.ok) return;
    const page = await response.json();
    const title = page.title || (page.name ? `Sign in to ${page.name}` : "Sign in");
    document.title = `${title} — EDUBASE`;
    $("brandName").textContent = page.name || "EDUBASE";
    $("brandTagline").textContent = page.tagline || "";
    $("brandTagline").classList.toggle("hidden", !page.tagline);
    $("loginTitle").textContent = title;
    if (page.logo_url) {
      const logo = $("brandLogo");
      logo.onerror = () => { logo.classList.add("hidden"); $("brandMark").classList.remove("hidden"); };
      logo.onload = () => { $("brandMark").classList.add("hidden"); };
      logo.alt = page.name || "";
      logo.src = page.logo_url;
      logo.classList.remove("hidden");
    }
    if (page.footer_note) {
      $("footerNote").textContent = page.footer_note;
      $("footerNote").classList.remove("hidden");
    }
    const root = document.documentElement.style;
    if (/^#[0-9a-fA-F]{6}$/.test(page.primary_color || "")) {
      root.setProperty("--gold", page.primary_color);
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(page.primary_color.slice(i, i + 2), 16));
      root.setProperty("--gold-soft", `rgba(${r}, ${g}, ${b}, 0.14)`);
    }
    if (/^#[0-9a-fA-F]{6}$/.test(page.background_color || "")) root.setProperty("--bg", page.background_color);
  } catch {
    // Keep the default page if the school's settings cannot be loaded.
  }
}
applySchoolPage();

// Someone already signed in goes straight to their area.
(async () => {
  let session = null;
  try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch {}
  if (!session || !session.token) return;
  try {
    const response = await fetch(session.area === "platform" ? "/platform/me" : "/api/auth/me", { headers: { "x-session-token": session.token, ...schoolHeaders(session.school) } });
    if (response.ok) return window.location.replace(destination(session.area));
  } catch {}
  sessionStorage.removeItem(SESSION_KEY);
})();
