// "My password": each signed-in person changes their own password.
(() => {
  const $ = (id) => document.getElementById(id);

  async function post(url, body) {
    return profileFetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }

  $("accountPasswordForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const message = $("accountPasswordMessage");
    if (form.elements.new_password.value !== form.elements.confirm_password.value) {
      message.textContent = "The two new passwords do not match.";
      return;
    }
    try {
      await post("/api/dashboard/account/password", {
        current_password: form.elements.current_password.value,
        new_password: form.elements.new_password.value,
      });
      form.reset();
      EdubaseActionBar.clearDirty();
      message.textContent = "Password changed. Other devices have been signed out.";
    } catch (err) {
      message.textContent = `Could not change password: ${err.message}`;
    }
  });

})();
