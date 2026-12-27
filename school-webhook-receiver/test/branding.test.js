const assert = require("node:assert/strict");
const test = require("node:test");
const {
  cleanHomePage,
  cleanPortalPage,
  cleanSignInPage,
  publicHomePage,
  publicPortalPage,
  publicSignInPage,
} = require("../signin-page");

test("school page settings accept safe fonts and reject unsupported or secret fields", () => {
  assert.equal(cleanSignInPage({ font_family: "georgia" }).value.font_family, "georgia");
  assert.match(cleanPortalPage({ font_family: "https://font.example" }).error, /supported font/);
  assert.match(cleanHomePage({ admin_api_key_hash: "secret" }).error, /Unknown page setting/);
  assert.match(cleanHomePage({ toString: "unexpected" }).error, /Unknown page setting/);
});

test("public school pages expose only their own display settings", () => {
  const home = publicHomePage("Alpha", { title: "Welcome", admin_api_key_hash: "secret" });
  assert.equal(home.name, "Alpha");
  assert.equal(home.title, "Welcome");
  assert.equal("admin_api_key_hash" in home, false);

  const login = publicSignInPage("Alpha", { title: "Alpha Sign In", footer_note: "Welcome" });
  assert.equal(login.title, "Alpha Sign In");
  assert.equal(login.font_family, "system");

  const portal = publicPortalPage("Alpha", { title: "Portal" });
  assert.equal(portal.title, "Portal");
  assert.equal(portal.background_color, "#0c0d10");
});
