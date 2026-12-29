const SIGN_IN_DEFAULTS = {
  title: "",
  tagline: "Payments, store and school records",
  logo_url: "",
  primary_color: "#d4af37",
  background_color: "#0c0d10",
  text_color: "#f3f4f6",
  font_family: "system",
  footer_note: "",
};

const HOME_DEFAULTS = {
  title: "",
  tagline: "Welcome to our school",
  intro_text: "",
  logo_url: "",
  primary_color: "#d4af37",
  background_color: "#0c0d10",
  text_color: "#f3f4f6",
  font_family: "system",
  footer_note: "",
  motto: "",
  address: "",
  contact: "",
  accent_color: "#d4af37",
  principal_name: "",
  principal_signature_url: "",
  next_term_resumption_date: "",
};

const PORTAL_DEFAULTS = {
  title: "",
  tagline: "Payments, store and school records",
  logo_url: "",
  primary_color: "#d4af37",
  background_color: "#0c0d10",
  text_color: "#f3f4f6",
  font_family: "system",
  footer_note: "",
};

const TEXT_LIMITS = {
  title: 80,
  tagline: 160,
  intro_text: 2000,
  footer_note: 200,
  motto: 160,
  address: 300,
  contact: 160,
  principal_name: 120,
  principal_signature_url: 500,
  next_term_resumption_date: 80,
};
const FONT_FAMILIES = new Set(["system", "arial", "georgia", "verdana"]);
const HEX = /^#[0-9a-fA-F]{6}$/;

function cleanPage(input, defaults) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Invalid page settings" };
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(defaults, key)) return { error: `Unknown page setting: ${key}` };
  }

  const value = {};
  for (const key of Object.keys(defaults)) {
    const raw = input[key] ?? defaults[key];
    if (key in TEXT_LIMITS) {
      if (typeof raw !== "string") return { error: `${key.replace("_", " ")} must be text` };
      const text = raw.trim();
      if (text.length > TEXT_LIMITS[key]) return { error: `${key.replace("_", " ")} must be at most ${TEXT_LIMITS[key]} characters` };
      value[key] = text;
    } else if (key.endsWith("_color")) {
      const color = String(raw).trim();
      if (!HEX.test(color)) return { error: "Colours must look like #1a2b3c" };
      value[key] = color;
    } else if (key === "font_family") {
      if (!FONT_FAMILIES.has(raw)) return { error: "Choose a supported font" };
      value[key] = raw;
    } else if (key === "logo_url" || key === "principal_signature_url") {
      const logo = String(raw).trim();
      if (logo) {
        let url;
        try { url = new URL(logo); } catch { return { error: "The logo must be a full web address starting with https://" }; }
        if (url.protocol !== "https:" || logo.length > 500 || /\s/.test(logo)) {
          return { error: `${key === "logo_url" ? "The logo" : "The principal signature"} must be a full web address starting with https://` };
        }
      }
      value[key] = logo;
    }
  }
  return { value };
}

function publicPage(name, stored, defaults) {
  const value = { ...defaults };
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    for (const key of Object.keys(defaults)) {
      if (Object.hasOwn(stored, key)) value[key] = stored[key];
    }
  }
  return { name, ...value };
}

const cleanSignInPage = (input) => cleanPage(input, SIGN_IN_DEFAULTS);
const cleanHomePage = (input) => cleanPage(input, HOME_DEFAULTS);
const cleanPortalPage = (input) => cleanPage(input, PORTAL_DEFAULTS);
const publicSignInPage = (name, stored) => publicPage(name, stored, SIGN_IN_DEFAULTS);
const publicHomePage = (name, stored) => publicPage(name, stored, HOME_DEFAULTS);
const publicPortalPage = (name, stored) => publicPage(name, stored, PORTAL_DEFAULTS);

module.exports = {
  SIGN_IN_DEFAULTS,
  HOME_DEFAULTS,
  PORTAL_DEFAULTS,
  FONT_FAMILIES,
  cleanSignInPage,
  cleanHomePage,
  cleanPortalPage,
  publicSignInPage,
  publicHomePage,
  publicPortalPage,
};
