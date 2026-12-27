const slug = (location.pathname.match(/^\/school\/([a-z0-9-]+)\/home\/?$/) || [])[1] || "";

async function loadSchoolHome() {
  if (!slug) throw new Error("This school home link is not valid.");
  const response = await fetch("/api/school-home", { headers: { "x-school-slug": slug } });
  const page = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(page.error || `HTTP ${response.status}`);

  const name = page.name || "School";
  const title = page.title || name;
  document.title = `${title} — EDUBASE`;
  document.getElementById("homeBrandName").textContent = name;
  document.getElementById("homeTitle").textContent = title;
  document.getElementById("homeTagline").textContent = page.tagline || "";
  document.getElementById("homeTagline").classList.toggle("hidden", !page.tagline);
  document.getElementById("homeIntro").textContent = page.intro_text || "";
  document.getElementById("homeIntro").classList.toggle("hidden", !page.intro_text);
  window.applySchoolBranding(page);

  if (page.logo_url) {
    const logo = document.getElementById("homeLogo");
    logo.alt = name;
    logo.src = page.logo_url;
    logo.onload = () => {
      logo.classList.remove("hidden");
      document.getElementById("homeBrandMark").classList.add("hidden");
    };
  }

  const signInLink = document.getElementById("homeSignInLink");
  signInLink.href = `/school/${encodeURIComponent(slug)}`;
  const footer = document.getElementById("homeFooter");
  footer.textContent = page.footer_note || "";
  footer.classList.toggle("hidden", !page.footer_note);
}

loadSchoolHome().catch((err) => {
  document.getElementById("homeError").textContent = `Could not load this school's homepage: ${err.message}`;
});
