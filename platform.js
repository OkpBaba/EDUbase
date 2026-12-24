let platformKey = "";
const $ = (id) => document.getElementById(id);

async function call(url, body) {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-admin-key": platformKey, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

function showKey(result) {
  $("newKey").textContent = `Admin key for ${result.school.name} (shown once, copy it now): ${result.admin_key}`;
}

async function attempt(work) {
  $("platformMessage").textContent = "";
  try { await work(); } catch (err) { $("platformMessage").textContent = err.message; }
}

function cell(row, text) {
  const td = row.insertCell();
  td.textContent = text;
  return td;
}

function action(parent, label, work) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary small";
  button.textContent = label;
  button.addEventListener("click", () => attempt(work));
  parent.append(button, " ");
}

async function load() {
  const { schools, base_domain: domain } = await call("/platform/schools");
  $("schoolsBody").replaceChildren();
  for (const school of schools) {
    const row = $("schoolsBody").insertRow();
    cell(row, school.name);
    cell(row, domain ? `${school.slug}.${domain}` : school.slug);
    cell(row, school.has_admin_key ? "Set" : "Not set");
    cell(row, school.has_webhook_secret ? "Set" : "Not set");
    const actions = row.insertCell();
    action(actions, "New admin key", async () => {
      if (!window.confirm(`Create a new key for ${school.name}? The old one stops working.`)) return;
      showKey(await call(`/platform/schools/${school.id}/admin-key`, {}));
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

$("keyForm").addEventListener("submit", (event) => {
  event.preventDefault();
  platformKey = $("platformKey").value.trim();
  attempt(load);
});

$("schoolForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  attempt(async () => {
    showKey(await call("/platform/schools", Object.fromEntries(new FormData(form))));
    form.reset();
    await load();
  });
});
