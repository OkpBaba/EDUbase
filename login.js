const SESSION_KEY = "edubase.session";
const $ = (id) => document.getElementById(id);
let schoolSlug = (location.pathname.match(/^\/school\/([a-z0-9-]+)\/?$/) || [])[1] || "";
const isDeveloperPage = !schoolSlug;
const schoolHeaders = (slug) => (slug ? { "x-school-slug": slug } : {});
const message = (text) => { $("loginMessage").textContent = text || ""; };

// School owners and admins sign in with their staff code and password; only the developer page uses a key.
if (!isDeveloperPage) {
  $("tabKey").classList.add("hidden");
}

if (isDeveloperPage) {
  $("loginTabs").classList.add("hidden");
  $("tabStaff").classList.add("hidden");
  $("staffForm").classList.add("hidden");
  $("keyForm").classList.remove("hidden");
  $("loginHelp").classList.add("hidden");
  $("keyLabel").textContent = "Developer key";
  $("loginTitle").textContent = "Developer sign in";
  $("brandName").textContent = "EDUBASE Developer";
  $("brandTagline").textContent = "Platform administration";
  $("adminKey").focus();
}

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
    await schoolPageReady;
    const loginUrl = isDeveloperPage ? "/api/auth/platform-key-login" : url;
    const response = await fetch(loginUrl, { method: "POST", headers: { "Content-Type": "application/json", ...schoolHeaders(schoolSlug) }, body: JSON.stringify(body) });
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
  submit(event, "/api/auth/platform-key-login", { key: $("adminKey").value }, "That key was not recognised."));

// Each school page loads only public display settings; the developer page never loads a school's branding.
async function applySchoolPage() {
  if (isDeveloperPage) return;
  try {
    const response = await fetch("/api/school-page", { headers: schoolHeaders(schoolSlug) });
    if (!response.ok) return;
    const page = await response.json();
    schoolSlug = page.slug || schoolSlug;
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
    window.applySchoolBranding(page);
    const homeLink = $("schoolHomeLink");
    homeLink.href = `/school/${encodeURIComponent(schoolSlug)}/home`;
    homeLink.classList.remove("hidden");
  } catch (err) {
    message(`Could not load this school's sign-in page: ${err.message}`);
  }
}
const schoolPageReady = applySchoolPage();

// Someone already signed in goes straight to their area.
(async () => {
  let session = null;
  try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch {}
  if (!session || !session.token) return;
  if ((session.area === "platform") !== isDeveloperPage) {
    sessionStorage.removeItem(SESSION_KEY);
    return;
  }
  try {
    const response = await fetch(session.area === "platform" ? "/platform/me" : "/api/auth/me", { headers: { "x-session-token": session.token, ...schoolHeaders(session.school) } });
    if (response.ok) return window.location.replace(destination(session.area));
  } catch {}
  sessionStorage.removeItem(SESSION_KEY);
})();
