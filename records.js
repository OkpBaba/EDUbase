// Business records screen. Front-desk staff enter receipts, invoices and expenses; the bursar, admin and owner see the books;
// the storekeeper sees and counts stock. The server enforces every permission; this only shows what each role uses.
const RECORDS_ENTRY_ROLES = ["owner", "admin", "bursar", "receptionist", "secretary"];
const RECORDS_BOOK_ROLES = ["owner", "admin", "bursar"];
const RECORDS_STOCK_ROLES = ["owner", "admin", "bursar", "storekeeper"];
const RECORDS_METHODS = [["cash", "Cash"], ["bank_transfer", "Bank transfer"], ["pos", "POS"], ["cheque", "Cheque"], ["other", "Other"]];
const RECORDS_DOC_LABELS = { receipt: "Receipt", invoice: "Invoice", expense: "Expense" };

let recordsCatalog = [];
let recordsBound = false;

const recordsEl = (id) => document.getElementById(id);
// Money with the minus sign before the naira sign, e.g. -₦31,000.50.
const recordsMoney = (value) => {
  const n = Number(value) || 0;
  return `${n < 0 ? "-" : ""}${formatMoney(Math.abs(n))}`;
};

// Local date and time in the form a datetime-local field uses.
function recordsLocalNow() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

function recordsWhen(iso) {
  return iso ? new Date(iso).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) : "";
}

// Late entries are shaded red. The later the entry, measured from payment to logging, the thicker and stronger the red.
// It starts at 24 hours and reaches full strength at seven days.
function recordsLateStyle(d) {
  if (!d.late) return "";
  const hours = (new Date(d.entered_at) - new Date(d.paid_at)) / 3600000;
  const extra = Math.min(1, Math.max(0, (hours - 24) / (24 * 6)));
  const width = 2 + Math.round(extra * 8);
  const alpha = (0.15 + extra * 0.45).toFixed(2);
  return ` class="record-late" style="--late-width: ${width}px; --late-alpha: ${alpha}"`;
}

function recordsMethodLabel(code) {
  const found = RECORDS_METHODS.find(([value]) => value === code);
  return found ? found[1] : code;
}

function recordsItemOptions() {
  return `<option value="">Not in the catalog</option>${recordsCatalog.map((item) =>
    `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}</option>`).join("")}`;
}

function recordsLineHtml() {
  return `<div class="record-line" data-line>
    <select data-field="item" aria-label="Catalog item">${recordsItemOptions()}</select>
    <select data-field="variation" aria-label="Size or colour" style="visibility: hidden"></select>
    <input data-field="description" maxlength="200" placeholder="Description" aria-label="Description" />
    <input data-field="quantity" type="number" min="0.001" step="0.001" value="1" aria-label="Quantity" />
    <input data-field="unit_price" type="number" min="0" step="0.01" placeholder="Unit price (₦)" aria-label="Unit price" />
    <span data-field="amount" class="record-amount">${recordsMoney(0)}</span>
    <button type="button" class="secondary" data-action="remove-line">Remove</button>
  </div>`;
}

function recordsEntryPanelHtml() {
  return `<section class="records-panel" aria-labelledby="recordsEntryTitle">
    <h3 id="recordsEntryTitle">Enter a receipt, invoice or expense</h3>
    <form id="recordEntryForm" data-no-save novalidate>
      <div class="record-grid">
        <label>Type
          <select id="recDocType">
            <option value="receipt">Receipt</option>
            <option value="invoice">Invoice</option>
            <option value="expense">Expense</option>
          </select>
        </label>
        <label>Date and time of payment
          <input id="recPaidAt" type="datetime-local" required />
        </label>
        <label id="recPartyLabel">Who paid
          <input id="recParty" maxlength="160" required />
        </label>
        <label>How it was paid
          <select id="recMethod">${RECORDS_METHODS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>
        </label>
        <label>Financial institution
          <input id="recInstitution" maxlength="120" required placeholder="e.g. Cash, GTBank, Moniepoint POS" />
        </label>
      </div>
      <div id="recSaleFields">
        <div id="recLines" class="record-lines"></div>
        <div class="record-actions">
          <button type="button" class="secondary" id="recAddLine">Add item</button>
          <p class="record-total">Total <strong id="recTotal">${recordsMoney(0)}</strong></p>
        </div>
      </div>
      <div id="recExpenseFields" class="record-grid hidden">
        <label>What it was for <input id="recCategory" maxlength="80" /></label>
        <label>Amount (₦) <input id="recAmount" type="number" min="0.01" step="0.01" /></label>
      </div>
      <label>Notes <input id="recNotes" maxlength="500" /></label>
      <div class="record-actions">
        <button type="submit" id="recSave">Save record</button>
      </div>
      <p id="recEntryMessage" class="record-message" role="status"></p>
    </form>
  </section>`;
}

function recordsMyDayHtml() {
  return `<section class="records-panel" aria-labelledby="recordsMyDayTitle">
    <h3 id="recordsMyDayTitle">Today's entries</h3>
    <p class="record-totals" id="recMyDayTotals"></p>
    <div class="table-wrap"><table><thead><tr>
      <th>No.</th><th>Type</th><th>Party</th><th>Total</th><th>Paid</th><th>Entered</th><th>Status</th>
    </tr></thead><tbody id="recMyDayBody"></tbody></table></div>
  </section>`;
}

function recordsBooksHtml() {
  return `<section class="records-panel" aria-labelledby="recordsBooksTitle">
    <h3 id="recordsBooksTitle">Books</h3>
    <label>Term <select id="recTerm"></select></label>
    <div id="recSummary"></div>
    <h4>Documents</h4>
    <div class="table-wrap"><table><thead><tr>
      <th>Type</th><th>No.</th><th>Party</th><th>Total</th><th>Paid</th><th>Entered by</th><th>Status</th><th></th>
    </tr></thead><tbody id="recDocsBody"></tbody></table></div>
    <p id="recBooksMessage" class="record-message" role="status"></p>
  </section>`;
}

function recordsFlagsHtml() {
  return `<section class="records-panel" aria-labelledby="recordsFlagsTitle">
    <h3 id="recordsFlagsTitle">Logged more than 24 hours after payment</h3>
    <div class="table-wrap"><table><thead><tr>
      <th>Type</th><th>No.</th><th>Party</th><th>Total</th><th>Paid</th><th>Entered</th><th>Entered by</th><th>Status</th>
    </tr></thead><tbody id="recFlagsBody"></tbody></table></div>
  </section>`;
}

function recordsStockHtml() {
  return `<section class="records-panel" aria-labelledby="recordsStockTitle">
    <h3 id="recordsStockTitle">Stock in the shop</h3>
    <div class="table-wrap"><table><thead><tr><th>Item</th><th>Size or colour</th><th>On hand</th><th>Sold before stock was recorded</th></tr></thead>
      <tbody id="recStockBody"></tbody></table></div>
    <div class="record-grid">
      <form id="recStockInForm" data-no-save novalidate>
        <h4>Stock received</h4>
        <label>Item <select id="recStockInItem" required>${recordsItemOptions()}</select></label>
        <label>Quantity <input id="recStockInQty" type="number" min="0.001" step="0.001" required /></label>
        <button type="submit">Record stock received</button>
      </form>
      <form id="recCountForm" data-no-save novalidate>
        <h4>Physical count</h4>
        <label>Item <select id="recCountItem" required>${recordsItemOptions()}</select></label>
        <label>Counted quantity <input id="recCountQty" type="number" min="0" step="0.001" required /></label>
        <button type="submit">Record count</button>
      </form>
    </div>
    <p id="recStockMessage" class="record-message" role="status"></p>
  </section>`;
}

function recordsVariationOptions(item) {
  const variations = (item && item.variations) || [];
  if (!variations.length) return "";
  return `<option value="">No size or colour</option>${variations.map((v) =>
    `<option value="${escapeHtml(v.id)}">${escapeHtml(v.variation_type)}: ${escapeHtml(v.variation_value)}</option>`).join("")}`;
}

function recordsFindItem(id) {
  return recordsCatalog.find((item) => String(item.id) === String(id));
}

// Fills a variation select from the chosen item. Hides it when the item has no sizes or colours.
function recordsFillVariation(select, itemId) {
  const item = recordsFindItem(itemId);
  const options = recordsVariationOptions(item);
  select.innerHTML = options;
  // Hidden by visibility, not display, so the grid keeps its column for the row.
  select.style.visibility = options ? "visible" : "hidden";
}

function recordsRecalc() {
  let total = 0;
  document.querySelectorAll("#recLines [data-line]").forEach((row) => {
    const qty = Number(row.querySelector('[data-field="quantity"]').value) || 0;
    const price = Number(row.querySelector('[data-field="unit_price"]').value) || 0;
    const amount = qty * price;
    total += amount;
    row.querySelector('[data-field="amount"]').textContent = recordsMoney(amount);
  });
  recordsEl("recTotal").textContent = recordsMoney(total);
}

function recordsSetDocType(docType) {
  const expense = docType === "expense";
  recordsEl("recSaleFields").classList.toggle("hidden", expense);
  recordsEl("recExpenseFields").classList.toggle("hidden", !expense);
  recordsEl("recPartyLabel").firstChild.textContent = expense ? "Who was paid " : "Who paid ";
  if (!expense && !document.querySelector("#recLines [data-line]")) addRecordsLine();
}

function addRecordsLine() {
  const holder = recordsEl("recLines");
  holder.insertAdjacentHTML("beforeend", recordsLineHtml());
  recordsRecalc();
}

async function recordsSubmitEntry(event) {
  event.preventDefault();
  const message = recordsEl("recEntryMessage");
  const docType = recordsEl("recDocType").value;
  const paidAt = recordsEl("recPaidAt").value;
  const party = recordsEl("recParty").value.trim();
  const institution = recordsEl("recInstitution").value.trim();
  if (!paidAt || !party || !institution) {
    message.textContent = "Enter the payment time, the name, and the financial institution.";
    return;
  }
  const body = {
    doc_type: docType,
    paid_at: new Date(paidAt).toISOString(),
    party_name: party,
    payment_method: recordsEl("recMethod").value,
    financial_institution: institution,
  };
  const notes = recordsEl("recNotes").value.trim();
  if (notes) body.notes = notes;

  if (docType === "expense") {
    body.category = recordsEl("recCategory").value.trim();
    body.amount = recordsEl("recAmount").value;
  } else {
    const rows = Array.from(document.querySelectorAll("#recLines [data-line]"));
    if (!rows.length) {
      message.textContent = "Add at least one item.";
      return;
    }
    body.lines = rows.map((row) => {
      const itemId = row.querySelector('[data-field="item"]').value;
      const variationId = row.querySelector('[data-field="variation"]').value;
      const line = {
        description: row.querySelector('[data-field="description"]').value.trim(),
        quantity: row.querySelector('[data-field="quantity"]').value,
        unit_price: row.querySelector('[data-field="unit_price"]').value,
      };
      if (itemId) line.inventory_item_id = Number(itemId);
      if (variationId) line.inventory_item_variation_id = Number(variationId);
      return line;
    });
  }

  const save = recordsEl("recSave");
  save.disabled = true;
  try {
    const response = await adminFetch("/api/dashboard/records/documents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    const saved = `${RECORDS_DOC_LABELS[docType]} ${result.document.doc_number} saved.`;
    message.textContent = result.late
      ? `${saved} It was logged more than 24 hours after payment, so it is flagged for the owner and admin.`
      : saved;
    recordsResetEntry();
    await recordsRefreshMyDay();
  } catch (err) {
    message.textContent = `Could not save: ${err.message}`;
  } finally {
    save.disabled = false;
  }
}

// Clears the entry for the next receipt. The type and payment method stay, since they repeat often.
function recordsResetEntry() {
  recordsEl("recParty").value = "";
  recordsEl("recInstitution").value = recordsEl("recMethod").value === "cash" ? "Cash" : "";
  recordsEl("recNotes").value = "";
  recordsEl("recCategory").value = "";
  recordsEl("recAmount").value = "";
  recordsEl("recPaidAt").value = recordsLocalNow();
  recordsEl("recLines").innerHTML = "";
  if (recordsEl("recDocType").value !== "expense") addRecordsLine();
  recordsRecalc();
}

async function recordsRefreshMyDay() {
  const body = recordsEl("recMyDayBody");
  if (!body) return;
  const response = await adminFetch("/api/dashboard/records/my-day");
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    body.innerHTML = `<tr><td colspan="7" class="muted">${escapeHtml(data.error || "Could not load today's entries")}</td></tr>`;
    return;
  }
  recordsEl("recMyDayTotals").textContent =
    `Money in ${recordsMoney(data.totals.money_in)} · Money out ${recordsMoney(data.totals.money_out)} · ${data.totals.entries} entries`;
  body.innerHTML = data.entries.length ? data.entries.map((e) => `<tr${recordsLateStyle(e)}>
      <td>${escapeHtml(RECORDS_DOC_LABELS[e.doc_type])} ${escapeHtml(e.doc_number)}</td>
      <td>${escapeHtml(e.doc_type)}</td>
      <td>${escapeHtml(e.party_name)}</td>
      <td>${recordsMoney(e.total)}</td>
      <td>${escapeHtml(recordsWhen(e.paid_at))}</td>
      <td>${escapeHtml(recordsWhen(e.entered_at))}</td>
      <td>${e.reversed ? "Reversed" : e.late ? "Late, flagged" : "Saved"}</td>
    </tr>`).join("") : `<tr><td colspan="7" class="muted">Nothing entered today yet.</td></tr>`;
}

async function recordsRefreshBooks() {
  const termSelect = recordsEl("recTerm");
  const termId = termSelect.value;
  const query = termId ? `?term_id=${encodeURIComponent(termId)}` : "";
  const message = recordsEl("recBooksMessage");
  message.textContent = "";
  const [summaryRes, docsRes] = await Promise.all([
    adminFetch(`/api/dashboard/records/summary${query}`),
    adminFetch(`/api/dashboard/records/documents${query}`),
  ]);
  const summary = await summaryRes.json().catch(() => ({}));
  const docs = await docsRes.json().catch(() => ({}));
  if (!summaryRes.ok || !docsRes.ok) {
    message.textContent = `Could not load the books: ${escapeHtml((summary.error || docs.error) || "error")}`;
    return;
  }
  const t = summary.totals;
  const net = Number(t.money_in) - Number(t.money_out);
  recordsEl("recSummary").innerHTML = `
    <p class="record-totals">Money in <strong>${recordsMoney(t.money_in)}</strong> ·
      Money out <strong>${recordsMoney(t.money_out)}</strong> ·
      Net <strong>${recordsMoney(net)}</strong> ·
      Late entries <strong>${escapeHtml(t.late_entries)}</strong></p>
    <h4>By payment method and institution</h4>
    <div class="table-wrap"><table><thead><tr><th>Type</th><th>Method</th><th>Institution</th><th>Count</th><th>Net</th></tr></thead><tbody>
      ${summary.by_method.map((r) => `<tr><td>${escapeHtml(RECORDS_DOC_LABELS[r.doc_type])}</td>
        <td>${escapeHtml(recordsMethodLabel(r.payment_method))}</td><td>${escapeHtml(r.financial_institution)}</td>
        <td>${escapeHtml(r.count)}</td><td>${recordsMoney(r.net)}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">No entries this term.</td></tr>'}
    </tbody></table></div>
    <h4>Sales book</h4>
    <div class="table-wrap"><table><thead><tr><th>Item</th><th>Size or colour</th><th>Quantity sold</th><th>Amount</th></tr></thead><tbody>
      ${summary.sales_book.map((r) => `<tr><td>${escapeHtml(r.item)}</td><td>${escapeHtml(r.variation_value || "")}</td>
        <td>${escapeHtml(r.quantity_sold)}</td><td>${recordsMoney(r.amount)}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">No sales this term.</td></tr>'}
    </tbody></table></div>
    <h4>Expense book</h4>
    <div class="table-wrap"><table><thead><tr><th>Category</th><th>Paid to</th><th>Count</th><th>Amount</th></tr></thead><tbody>
      ${summary.expense_book.map((r) => `<tr><td>${escapeHtml(r.category)}</td><td>${escapeHtml(r.party_name)}</td>
        <td>${escapeHtml(r.count)}</td><td>${recordsMoney(r.net)}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">No expenses this term.</td></tr>'}
    </tbody></table></div>`;

  recordsEl("recDocsBody").innerHTML = docs.documents.map((d) => `<tr${recordsLateStyle(d)}>
      <td>${escapeHtml(RECORDS_DOC_LABELS[d.doc_type])}</td>
      <td>${escapeHtml(d.doc_number)}</td>
      <td>${escapeHtml(d.party_name)}</td>
      <td>${recordsMoney(d.total)}</td>
      <td>${escapeHtml(recordsWhen(d.paid_at))}</td>
      <td>${escapeHtml(d.entered_by_name)}</td>
      <td>${d.reversed ? "Reversed" : d.late ? "Late, flagged" : "Saved"}</td>
      <td>${d.reversed ? "" : `<button type="button" class="secondary" data-action="reverse" data-id="${escapeHtml(d.id)}">Reverse</button>`}</td>
    </tr>`).join("") || '<tr><td colspan="8" class="muted">No records this term.</td></tr>';
}

async function recordsRefreshFlags() {
  const response = await adminFetch("/api/dashboard/records/flags");
  const data = await response.json().catch(() => ({}));
  const body = recordsEl("recFlagsBody");
  if (!response.ok) {
    body.innerHTML = `<tr><td colspan="8" class="muted">${escapeHtml(data.error || "Could not load flags")}</td></tr>`;
    return;
  }
  body.innerHTML = data.flagged.map((d) => `<tr${recordsLateStyle(d)}>
      <td>${escapeHtml(RECORDS_DOC_LABELS[d.doc_type])}</td>
      <td>${escapeHtml(d.doc_number)}</td>
      <td>${escapeHtml(d.party_name)}</td>
      <td>${recordsMoney(d.total)}</td>
      <td>${escapeHtml(recordsWhen(d.paid_at))}</td>
      <td>${escapeHtml(recordsWhen(d.entered_at))}</td>
      <td>${escapeHtml(d.entered_by_name)}</td>
      <td>${d.reversed ? "Reversed" : "Flagged"}</td>
    </tr>`).join("") || '<tr><td colspan="8" class="muted">No late entries.</td></tr>';
}

async function recordsRefreshStock() {
  const response = await adminFetch("/api/dashboard/records/stock");
  const data = await response.json().catch(() => ({}));
  const body = recordsEl("recStockBody");
  if (!response.ok) {
    body.innerHTML = `<tr><td colspan="4" class="muted">${escapeHtml(data.error || "Could not load stock")}</td></tr>`;
    return;
  }
  body.innerHTML = data.stock.map((s) => `<tr>
      <td>${escapeHtml(s.item_name)}</td>
      <td>${escapeHtml(s.variation_value ? `${s.variation_type}: ${s.variation_value}` : "")}</td>
      <td>${escapeHtml(s.quantity_on_hand)}</td>
      <td>${Number(s.sold_before_stock) > 0 ? escapeHtml(s.sold_before_stock) : ""}</td>
    </tr>`).join("") || '<tr><td colspan="4" class="muted">No stock movements yet.</td></tr>';
}

async function recordsReverse(id) {
  const reason = window.prompt("Why is this record being reversed? The reason is kept with it.");
  if (!reason || !reason.trim()) return;
  const response = await adminFetch(`/api/dashboard/records/documents/${encodeURIComponent(id)}/reversals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: reason.trim() }),
  });
  const result = await response.json().catch(() => ({}));
  // Refresh first: refreshing the books clears the message line, so the result is written after it.
  if (response.ok) await Promise.all([recordsRefreshBooks(), recordsRefreshFlags()]);
  recordsEl("recBooksMessage").textContent = response.ok
    ? "Reversed. The books and stock are updated."
    : `Could not reverse: ${result.error || `HTTP ${response.status}`}`;
}

async function recordsStockIn(event) {
  event.preventDefault();
  const message = recordsEl("recStockMessage");
  const response = await adminFetch("/api/dashboard/records/stock-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inventory_item_id: Number(recordsEl("recStockInItem").value), quantity: recordsEl("recStockInQty").value }),
  });
  const result = await response.json().catch(() => ({}));
  message.textContent = response.ok ? "Stock received recorded." : `Could not record: ${result.error || `HTTP ${response.status}`}`;
  if (response.ok) {
    recordsEl("recStockInQty").value = "";
    await recordsRefreshStock();
  }
}

async function recordsCount(event) {
  event.preventDefault();
  const message = recordsEl("recStockMessage");
  const response = await adminFetch("/api/dashboard/records/stock-counts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inventory_item_id: Number(recordsEl("recCountItem").value), counted_quantity: recordsEl("recCountQty").value }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    message.textContent = `Could not record the count: ${result.error || `HTTP ${response.status}`}`;
    return;
  }
  const c = result.count;
  message.textContent = `The books showed ${c.system_quantity}, you counted ${c.counted_quantity}. ` +
    (Number(c.difference) === 0 ? "No difference." : `Adjusted by ${c.difference}.`);
  recordsEl("recCountQty").value = "";
  await recordsRefreshStock();
}

// Adds a listener once. The screen's markup is redrawn on each visit, but the listeners on the root stay.
function bindRecordsUi() {
  if (recordsBound) return;
  recordsBound = true;
  const root = recordsEl("recordsRoot");
  root.addEventListener("submit", (event) => {
    if (event.target.id === "recordEntryForm") recordsSubmitEntry(event);
    if (event.target.id === "recStockInForm") recordsStockIn(event);
    if (event.target.id === "recCountForm") recordsCount(event);
  });
  root.addEventListener("click", (event) => {
    const button = event.target.closest("[data-action]");
    if (button) {
      if (button.dataset.action === "remove-line") {
        button.closest("[data-line]").remove();
        recordsRecalc();
      }
      if (button.dataset.action === "reverse") recordsReverse(button.dataset.id);
      return;
    }
    if (event.target.id === "recAddLine") addRecordsLine();
  });
  root.addEventListener("change", (event) => {
    if (event.target.id === "recDocType") recordsSetDocType(event.target.value);
    if (event.target.id === "recMethod" && recordsEl("recInstitution").value === "") {
      recordsEl("recInstitution").value = event.target.value === "cash" ? "Cash" : "";
    }
    if (event.target.id === "recTerm") recordsRefreshBooks();
    const row = event.target.closest("[data-line]");
    if (row && event.target.dataset.field === "item") {
      const item = recordsFindItem(event.target.value);
      recordsFillVariation(row.querySelector('[data-field="variation"]'), event.target.value);
      if (item) {
        row.querySelector('[data-field="description"]').value = item.name;
        row.querySelector('[data-field="unit_price"]').value = item.unit_price;
      }
      recordsRecalc();
    }
  });
  root.addEventListener("input", (event) => {
    if (event.target.closest("[data-line]")) recordsRecalc();
  });
}

// Draws the panels for the current role and loads their data.
async function loadRecords() {
  const root = recordsEl("recordsRoot");
  const role = currentRole;
  const panels = [];
  if (RECORDS_ENTRY_ROLES.includes(role)) panels.push(recordsEntryPanelHtml(), recordsMyDayHtml());
  if (RECORDS_BOOK_ROLES.includes(role)) panels.push(recordsBooksHtml(), recordsFlagsHtml());
  if (RECORDS_STOCK_ROLES.includes(role)) panels.push(recordsStockHtml());
  root.innerHTML = panels.join("");
  bindRecordsUi();

  const itemsRes = await adminFetch("/api/dashboard/records/items");
  const itemsData = await itemsRes.json().catch(() => ({}));
  recordsCatalog = itemsRes.ok ? itemsData.items : [];

  if (recordsEl("recordEntryForm")) {
    recordsEl("recPaidAt").value = recordsLocalNow();
    recordsEl("recMethod").value = "cash";
    recordsEl("recInstitution").value = "Cash";
    recordsSetDocType("receipt");
    recordsRecalc();
    if (!recordsCatalog.length) {
      recordsEl("recEntryMessage").textContent = "No catalog items yet. Items can still be entered by description.";
    }
    await recordsRefreshMyDay();
  }
  if (recordsEl("recTerm")) {
    const termsRes = await adminFetch("/api/dashboard/records/terms");
    const terms = (await termsRes.json().catch(() => ({}))).terms || [];
    recordsEl("recTerm").innerHTML = terms.map((t) =>
      `<option value="${escapeHtml(t.id)}"${t.is_current ? " selected" : ""}>${escapeHtml(t.session_name)} · ${escapeHtml(t.term)}${t.is_current ? " (current)" : ""}</option>`).join("");
    await recordsRefreshBooks();
  }
  if (recordsEl("recFlagsBody")) await recordsRefreshFlags();
  if (recordsEl("recStockBody")) {
    recordsEl("recStockInItem").innerHTML = recordsItemOptions();
    recordsEl("recCountItem").innerHTML = recordsItemOptions();
    await recordsRefreshStock();
  }
  if (!root.dataset.loaded) root.dataset.loaded = "true";
}
