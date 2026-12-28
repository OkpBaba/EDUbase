// Top action bar for section pages: "Back to previous menu" and "Save".
// Save submits the section's form that was changed last, so each section keeps its own save handler.
(() => {
  const TRAIL_KEY = "edubase.trail";
  const MAX_TRAIL = 40;
  const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

  // Count requests that change data, so Save can show progress and the outcome.
  const writes = { active: 0, started: 0, lastOk: true };
  const listeners = new Set();
  const notify = () => listeners.forEach((listener) => listener());
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const method = String(init.method || (input && input.method) || "GET").toUpperCase();
    if (!WRITE_METHODS.has(method)) return nativeFetch(input, init);
    writes.active += 1;
    writes.started += 1;
    notify();
    return nativeFetch(input, init)
      .then((response) => { writes.lastOk = response.ok; return response; },
        (error) => { writes.lastOk = false; throw error; })
      .finally(() => { writes.active -= 1; notify(); });
  };

  const readTrail = () => {
    try { return JSON.parse(sessionStorage.getItem(TRAIL_KEY) || "[]").filter((p) => typeof p === "string"); } catch { return []; }
  };
  const writeTrail = (trail) => {
    try { sessionStorage.setItem(TRAIL_KEY, JSON.stringify(trail.slice(-MAX_TRAIL))); } catch {}
  };

  // Remember each page the person opens inside the app, so Back can return to the one before.
  const remember = (path = location.pathname) => {
    const trail = readTrail();
    if (trail[trail.length - 1] !== path) trail.push(path);
    writeTrail(trail);
  };

  const state = { bar: null, title: null, back: null, save: null, status: null, scope: null, parent: "/", navigate: null, dirty: null, pending: null };

  const setStatus = (text) => { if (state.status) state.status.textContent = text; };
  const refreshSave = () => {
    if (!state.save) return;
    const form = state.dirty || (state.scope && state.scope.querySelector("form"));
    const hasForm = Boolean(form) && !form.hidden;
    state.save.hidden = !hasForm;
    state.save.disabled = !state.dirty || state.pending !== null;
    state.save.setAttribute("aria-busy", String(state.pending !== null));
    state.save.textContent = state.pending ? "Saving…" : "Save";
  };

  // A pending save finishes once the request it started has returned.
  const onWritesChanged = () => {
    const pending = state.pending;
    if (!pending) return;
    if (writes.active > 0) return;
    if (writes.started === pending.started) return;
    state.pending = null;
    if (writes.lastOk) {
      if (state.dirty === pending.form) state.dirty = null;
      setStatus("Saved");
    } else {
      setStatus("Not saved. Check the message on the page, then try again.");
    }
    refreshSave();
  };
  listeners.add(onWritesChanged);

  const markDirty = (event) => {
    const form = event.target && event.target.form;
    if (!form || !state.scope || !state.scope.contains(form) || form.dataset.noSave !== undefined) return;
    state.dirty = form;
    setStatus("Unsaved changes");
    refreshSave();
  };

  const doSave = () => {
    const form = state.dirty || (state.scope && state.scope.querySelector("form:not([data-no-save])"));
    if (!form) return;
    state.pending = { form, started: writes.started };
    setStatus("Saving…");
    refreshSave();
    form.requestSubmit();
    // No request started means the form stopped on its own check (for example, mismatched passwords).
    setTimeout(() => {
      if (state.pending && state.pending.started === writes.started) {
        state.pending = null;
        setStatus("Nothing was saved. Check the form for messages.");
        refreshSave();
      }
    }, 2000);
  };

  // Back never leaves the person stranded: the previous page in this visit, or the section's parent page.
  const back = () => {
    if (state.dirty && !window.confirm("You have unsaved changes. Leave this page without saving?")) return;
    state.dirty = null;
    const here = location.pathname;
    const trail = readTrail();
    while (trail.length && trail[trail.length - 1] === here) trail.pop();
    const previous = trail[trail.length - 1];
    const target = previous && previous !== here ? previous : state.parent;
    writeTrail(trail);
    if (state.navigate) state.navigate(target);
    else location.assign(target);
  };

  const init = ({ bar, title, back: backBtn, save, status, scope, parent, navigate, showBack = true }) => {
    state.bar = bar;
    state.title = title;
    state.back = backBtn;
    state.save = save;
    state.status = status;
    state.scope = scope;
    state.parent = parent;
    state.navigate = navigate || null;
    if (backBtn) {
      backBtn.hidden = !showBack;
      backBtn.addEventListener("click", back);
    }
    if (save) save.addEventListener("click", doSave);
    document.addEventListener("input", markDirty, true);
    document.addEventListener("change", markDirty, true);
    remember();
  };

  // Shows the bar for a section; scope is the element holding that section's forms.
  const show = ({ label, scope, parent }) => {
    if (!state.bar) return;
    state.bar.hidden = false;
    state.title.textContent = label;
    state.scope = scope || null;
    if (parent) state.parent = parent;
    state.dirty = null;
    state.pending = null;
    setStatus("");
    refreshSave();
  };
  const hide = () => { if (state.bar) state.bar.hidden = true; };
  const setNavigate = (fn) => { state.navigate = fn; };
  const clearDirty = () => { state.dirty = null; setStatus(""); refreshSave(); };
  const hasUnsaved = () => Boolean(state.dirty);

  window.EdubaseActionBar = { init, show, hide, back, remember, readTrail, setNavigate, clearDirty, hasUnsaved, refreshSave };
})();
