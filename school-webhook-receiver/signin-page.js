// A school's sign-in page look: wording, logo and colours. Only these display settings are stored or shared.
const DEFAULTS = {
  title: "",
  tagline: "Payments, store and school records",
  logo_url: "",
  primary_color: "#d4af37",
  background_color: "#0c0d10",
  footer_note: "",
};
const LIMITS = { title: 80, tagline: 160, footer_note: 200 };
const HEX = /^#[0-9a-fA-F]{6}$/;

// Returns { value } with only known, valid settings, or { error }.
function cleanSignInPage(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Invalid sign-in page settings" };
  for (const key of Object.keys(input)) {
    if (!(key in DEFAULTS)) return { error: `Unknown sign-in page setting: ${key}` };
  }
  const value = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    const text = String(input[key] ?? "").trim();
    if (text.length > max) return { error: `${key.replace("_", " ")} must be at most ${max} characters` };
    value[key] = text;
  }
  for (const key of ["primary_color", "background_color"]) {
    const color = String(input[key] ?? DEFAULTS[key]).trim();
    if (!HEX.test(color)) return { error: "Colours must look like #1a2b3c" };
    value[key] = color;
  }
  const logo = String(input.logo_url ?? "").trim();
  if (logo) {
    let url;
    try { url = new URL(logo); } catch { return { error: "The logo must be a full web address starting with https://" }; }
    if (url.protocol !== "https:" || logo.length > 500 || /\s/.test(logo)) {
      return { error: "The logo must be a full web address starting with https://" };
    }
  }
  value.logo_url = logo;
  return { value };
}

// What the public sign-in page receives: defaults filled in, and the school's name.
function publicSignInPage(name, stored) {
  return { name, ...DEFAULTS, ...(stored && typeof stored === "object" ? stored : {}) };
}

module.exports = { DEFAULTS, cleanSignInPage, publicSignInPage };
