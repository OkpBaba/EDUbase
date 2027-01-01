// Business records: role boundaries, append-only guards, and the full entry-to-books flow on a real database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { execFileSync } = require("node:child_process");
const { roleAllows } = require("../auth");
const { decimal, text } = require("../records");

test("front-desk staff enter records and see only their own day", () => {
  for (const role of ["receptionist", "secretary"]) {
    assert.equal(roleAllows(role, "POST", "/dashboard/records/documents"), true, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/records/my-day"), true, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/records/items"), true, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/records/documents"), false, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/records/summary"), false, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/records/flags"), false, role);
    assert.equal(roleAllows(role, "POST", "/dashboard/records/documents/1/reversals"), false, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/records/stock"), false, role);
  }
});

test("front-desk staff can open the dashboard and change their own password, nothing more", () => {
  for (const role of ["receptionist", "secretary"]) {
    assert.equal(roleAllows(role, "GET", "/dashboard/school"), true, role);
    assert.equal(roleAllows(role, "POST", "/dashboard/account/password"), true, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/students"), false, role);
    assert.equal(roleAllows(role, "GET", "/dashboard/ledger"), false, role);
  }
});

test("bursars see the whole records and can reverse entries; storekeepers see only stock", () => {
  assert.equal(roleAllows("bursar", "GET", "/dashboard/records/documents"), true);
  assert.equal(roleAllows("bursar", "GET", "/dashboard/records/documents/7"), true);
  assert.equal(roleAllows("bursar", "GET", "/dashboard/records/flags"), true);
  assert.equal(roleAllows("bursar", "GET", "/dashboard/records/summary"), true);
  assert.equal(roleAllows("bursar", "POST", "/dashboard/records/documents/7/reversals"), true);
  assert.equal(roleAllows("storekeeper", "GET", "/dashboard/records/stock"), true);
  assert.equal(roleAllows("storekeeper", "POST", "/dashboard/records/stock-in"), true);
  assert.equal(roleAllows("storekeeper", "POST", "/dashboard/records/stock-counts"), true);
  assert.equal(roleAllows("storekeeper", "GET", "/dashboard/records/summary"), false);
  assert.equal(roleAllows("teacher", "POST", "/dashboard/records/documents"), false);
});

test("validation helpers keep money exact and reject malformed values", () => {
  assert.equal(decimal("2500", 2), "2500");
  assert.equal(decimal("12.5", 2), "12.5");
  assert.equal(decimal("1.2345", 2), null, "too many decimal places");
  assert.equal(decimal("0", 2), null, "zero is refused unless allowed");
  assert.equal(decimal("0", 2, { allowZero: true }), "0");
  assert.equal(decimal("1e9", 2), null, "exponent notation is refused");
  assert.equal(decimal("-5", 2), null);
  assert.equal(text("   ", 10), null);
  assert.equal(text("Ada", 10), "Ada");
});

test("records tables are append-only and tenant scoped in the migration", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", "030_edubase_business_records.sql"), "utf8");
  for (const table of ["records_documents", "records_document_lines", "records_reversals", "records_stock_counts", "records_stock_entries"]) {
    assert.match(sql, new RegExp(`'${table}'`), table);
  }
  assert.match(sql, /BEFORE UPDATE/i);
  assert.match(sql, /BEFORE DELETE/i);
  assert.match(sql, /BEFORE TRUNCATE/i);
  assert.match(sql, /receptionist/);
  assert.match(sql, /secretary/);
  assert.match(sql, /UNIQUE \(school_id, doc_type, doc_number\)/i);
});

const url = process.env.TEST_DATABASE_URL;

test("records: entry, late flag, books, stock, counts, reversals and immutability", { skip: !url && "set TEST_DATABASE_URL" }, async () => {
  Object.assign(process.env, {
    DATABASE_URL: url, ADMIN_API_KEY: "platform-key", MONIEPOINT_WEBHOOK_SECRET: "default-secret",
    TENANT_BASE_DOMAIN: "edu.test", NODE_ENV: "test",
  });
  execFileSync("node", ["migrate.js"], { cwd: path.join(__dirname, ".."), env: process.env, stdio: "pipe" });
  const app = require("../server");
  const { Pool } = require("pg");
  const db = new Pool({ connectionString: url });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));

  const call = (host, method, route, { key, token, body } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, method, path: route,
      headers: {
        host, "x-school-slug": host.split(".")[0],
        ...(raw ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) } : {}),
        ...(key ? { "x-admin-key": key } : {}), ...(token ? { "x-session-token": token } : {}),
      },
    }, (res) => {
      let out = "";
      res.on("data", (chunk) => { out += chunk; });
      res.on("end", () => { let json = {}; try { json = JSON.parse(out); } catch {} resolve({ ...json, status: res.statusCode }); });
    });
    req.on("error", reject);
    req.end(raw);
  });

  const suffix = `${process.pid}-${Date.now().toString(36)}`;
  const slug = `rec-${suffix}`;
  const H = `${slug}.edu.test`;
  const dev = { key: "platform-key" };
  try {
    const school = await call(H, "POST", "/platform/schools", { ...dev, body: { slug, name: "Records School", webhook_secret: "rec-secret" } });
    assert.equal(school.status, 201);
    const schoolId = school.school.id;
    const addStaff = (body) => call(H, "POST", `/platform/schools/${schoolId}/staff`, { ...dev, body });
    assert.equal((await addStaff({ staff_code: "RCOWN", first_name: "Ola", last_name: "Owner", role: "owner", password: "Owner-Pass-1" })).status, 201);
    assert.equal((await addStaff({ staff_code: "RCBUR", first_name: "Bayo", last_name: "Bursar", role: "bursar", password: "Bursar-Pass-1" })).status, 201);
    assert.equal((await addStaff({ staff_code: "RCREC", first_name: "Rita", last_name: "Reception", role: "receptionist", password: "Recep-Pass-1" })).status, 201);
    assert.equal((await addStaff({ staff_code: "RCSEC", first_name: "Sam", last_name: "Secretary", role: "secretary", password: "Secre-Pass-1" })).status, 201);
    assert.equal((await addStaff({ staff_code: "RCSTK", first_name: "Sola", last_name: "Store", role: "storekeeper", password: "Store-Pass-1" })).status, 201);

    const signIn = async (code, password) => (await call(H, "POST", "/api/auth/login", { body: { staff_code: code, password } })).token;
    const owner = await signIn("RCOWN", "Owner-Pass-1");
    const bursar = await signIn("RCBUR", "Bursar-Pass-1");
    const reception = await signIn("RCREC", "Recep-Pass-1");
    const secretary = await signIn("RCSEC", "Secre-Pass-1");
    const store = await signIn("RCSTK", "Store-Pass-1");
    assert.ok(owner && bursar && reception && secretary && store, "all staff sign in");

    // No current term yet: entry is refused rather than filed to nothing.
    const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();
    const noTerm = await call(H, "POST", "/api/dashboard/records/documents", { token: reception, body: {
      doc_type: "receipt", paid_at: hoursAgo(0.1), party_name: "Mr Musa", payment_method: "cash",
      financial_institution: "Cash", lines: [{ description: "Book", quantity: "1", unit_price: "1000" }] } });
    assert.equal(noTerm.status, 409);

    const [term] = (await db.query(
      `INSERT INTO academic_sessions (school_id, session_name, term, is_current)
       VALUES ($1, '2026/2027', 'First Term', TRUE) RETURNING id`, [schoolId])).rows;

    // Catalog: a book and shoes in two sizes.
    const book = (await db.query(
      `INSERT INTO inventory_items (school_id, name, unit_price, status) VALUES ($1, 'Mathematics Book', 2500, 'active') RETURNING id`,
      [schoolId])).rows[0].id;
    const shoes = (await db.query(
      `INSERT INTO inventory_items (school_id, name, unit_price, status) VALUES ($1, 'School Shoes', 9000, 'active') RETURNING id`,
      [schoolId])).rows[0].id;
    const size42 = (await db.query(
      `INSERT INTO inventory_item_variations (school_id, inventory_item_id, variation_type, variation_value)
       VALUES ($1, $2, 'size', '42') RETURNING id`, [schoolId, shoes])).rows[0].id;

    // The scenario from the plan: two books and a pair of shoes, bought by a parent for a child.
    const scenario = {
      doc_type: "receipt", paid_at: hoursAgo(0.2), party_name: "Mr Musa (parent)", payment_method: "pos",
      financial_institution: "Moniepoint POS", notes: "Primary 4 - Amaka",
      lines: [
        { inventory_item_id: book, description: "Mathematics Book", quantity: "2", unit_price: "2500" },
        { inventory_item_id: shoes, inventory_item_variation_id: size42, description: "School Shoes size 42", quantity: "1", unit_price: "9000" },
      ] };
    const first = await call(H, "POST", "/api/dashboard/records/documents", { token: reception, body: scenario });
    assert.equal(first.status, 201, JSON.stringify(first));
    assert.equal(Number(first.document.doc_number), 1);
    assert.equal(first.document.total, "14000.00");
    assert.equal(first.late, false);

    // Invoice numbering is separate from receipts. Paid 30 hours ago: accepted, but flagged.
    const late = await call(H, "POST", "/api/dashboard/records/documents", { token: secretary, body: {
      doc_type: "invoice", paid_at: hoursAgo(30), party_name: "Mrs Eze", payment_method: "bank_transfer",
      financial_institution: "GTBank", lines: [{ inventory_item_id: book, description: "Mathematics Book", quantity: "1", unit_price: "2500" }] } });
    assert.equal(late.status, 201);
    assert.equal(Number(late.document.doc_number), 1, "invoices count separately from receipts");
    assert.equal(late.late, true);

    // Expenses: an amount and a category, no lines.
    const expense = await call(H, "POST", "/api/dashboard/records/documents", { token: reception, body: {
      doc_type: "expense", paid_at: hoursAgo(1), party_name: "Ikeja Electric", category: "Utilities",
      payment_method: "bank_transfer", financial_institution: "Zenith Bank", amount: "45000.50" } });
    assert.equal(expense.status, 201, JSON.stringify(expense));
    assert.equal(expense.document.total, "45000.50");
    assert.equal((await call(H, "POST", "/api/dashboard/records/documents", { token: reception, body: {
      doc_type: "expense", paid_at: hoursAgo(1), party_name: "Shop", category: "Supplies", payment_method: "cash",
      financial_institution: "Cash", amount: "100", lines: [] } })).status, 400, "expenses take no lines");
    assert.equal((await call(H, "POST", "/api/dashboard/records/documents", { token: reception, body: {
      doc_type: "receipt", paid_at: new Date(Date.now() + 3600e3).toISOString(), party_name: "Future", payment_method: "cash",
      financial_institution: "Cash", lines: [{ description: "Book", quantity: "1", unit_price: "1" }] } })).status, 400, "future payment time");

    // Who sees what.
    const myDay = await call(H, "GET", "/api/dashboard/records/my-day", { token: reception });
    assert.equal(myDay.entries.length, 2, "receptionist sees only her own entries");
    assert.equal(myDay.entries.every((e) => e.id !== undefined), true);
    assert.equal((await call(H, "GET", "/api/dashboard/records/my-day", { token: secretary })).entries.length, 1);
    assert.equal((await call(H, "GET", "/api/dashboard/records/documents", { token: reception })).status, 403);

    // Flags name the person who entered the late invoice.
    const flags = await call(H, "GET", "/api/dashboard/records/flags", { token: bursar });
    assert.equal(flags.flagged.length, 1);
    assert.equal(flags.flagged[0].entered_by_name, "Sam Secretary");

    // Stock: the scenario sold two books and one pair of shoes before any stock was recorded. On hand never goes
    // below zero; the shortfall is shown separately.
    let stock = (await call(H, "GET", "/api/dashboard/records/stock", { token: store })).stock;
    const books = stock.find((s) => s.item_name === "Mathematics Book");
    assert.equal(Number(books.quantity_on_hand), 0);
    assert.equal(Number(books.sold_before_stock), 3);
    assert.equal(Number(stock.find((s) => s.item_name === "School Shoes").sold_before_stock), 1);

    assert.equal((await call(H, "POST", "/api/dashboard/records/stock-in", { token: store, body: {
      inventory_item_id: book, quantity: "10" } })).status, 201);
    const count = await call(H, "POST", "/api/dashboard/records/stock-counts", { token: store, body: {
      inventory_item_id: book, counted_quantity: "5" } });
    assert.equal(count.status, 201);
    assert.equal(count.count.system_quantity, "7.000", "books on the books before the count, after the 10 received");
    assert.equal(count.count.difference, "-2.000");
    stock = (await call(H, "GET", "/api/dashboard/records/stock", { token: store })).stock;
    assert.equal(Number(stock.find((s) => s.item_name === "Mathematics Book").quantity_on_hand), 5, "count adjustment applied");
    assert.equal(Number(stock.find((s) => s.item_name === "Mathematics Book").sold_before_stock), 0, "received stock covers the sales");

    // Reversal: a mistaken receipt comes off the books and its items return to stock.
    const bookBefore = (await call(H, "GET", "/api/dashboard/records/summary", { token: bursar })).totals;
    assert.equal((await call(H, "POST", `/api/dashboard/records/documents/${first.document.id}/reversals`,
      { token: reception, body: { reason: "Wrong child" } })).status, 403);
    const reversed = await call(H, "POST", `/api/dashboard/records/documents/${first.document.id}/reversals`,
      { token: bursar, body: { reason: "Entered against the wrong child" } });
    assert.equal(reversed.status, 201);
    assert.equal((await call(H, "POST", `/api/dashboard/records/documents/${first.document.id}/reversals`,
      { token: bursar, body: { reason: "Again" } })).status, 409, "a record is reversed once");
    stock = (await call(H, "GET", "/api/dashboard/records/stock", { token: store })).stock;
    assert.equal(Number(stock.find((s) => s.item_name === "School Shoes").quantity_on_hand), 0, "shoes back in stock");

    // Books: exact totals after the reversal. Receipt 14000 reversed, so only the 2500 invoice remains; expense 45000.50 out.
    const summary = await call(H, "GET", "/api/dashboard/records/summary", { token: bursar });
    assert.equal(bookBefore.money_in, "16500.00", "before the reversal both receipts counted");
    assert.equal(summary.totals.money_in, "2500.00");
    assert.equal(summary.totals.money_out, "45000.50");
    assert.equal(summary.totals.late_entries, 1);
    const sales = summary.sales_book.find((r) => r.item === "Mathematics Book");
    assert.equal(sales.quantity_sold, "1.000", "only the unreversed sale counts");

    // Numbering is gapless and survives a rejected entry.
    const next = await call(H, "POST", "/api/dashboard/records/documents", { token: reception, body: {
      doc_type: "receipt", paid_at: hoursAgo(0.5), party_name: "Next", payment_method: "cash",
      financial_institution: "Cash", lines: [{ description: "Pencil", quantity: "1", unit_price: "100" }] } });
    assert.equal(Number(next.document.doc_number), 2, "receipt numbers continue without gaps");

    // A new term: the next entry goes to it, and earlier records stay with the term they were entered in.
    await db.query(`UPDATE academic_sessions SET is_current = FALSE WHERE id = $1`, [term.id]);
    const [term2] = (await db.query(
      `INSERT INTO academic_sessions (school_id, session_name, term, is_current)
       VALUES ($1, '2026/2027', 'Second Term', TRUE) RETURNING id`, [schoolId])).rows;
    const newTerm = await call(H, "POST", "/api/dashboard/records/documents", { token: reception, body: {
      doc_type: "receipt", paid_at: hoursAgo(0.1), party_name: "Term two", payment_method: "cash",
      financial_institution: "Cash", lines: [{ description: "Bag", quantity: "1", unit_price: "500" }] } });
    assert.equal(newTerm.document.term_id, term2.id);
    const oldTotals = await call(H, "GET", `/api/dashboard/records/summary?term_id=${term.id}`, { token: bursar });
    assert.equal(oldTotals.totals.money_in, "2600.00", "first term keeps its own entries");

    // Immutability: the database refuses changes, deletes and truncation of records.
    await assert.rejects(db.query(`UPDATE records_documents SET total = 1 WHERE school_id = $1`, [schoolId]), /append-only/);
    await assert.rejects(db.query(`DELETE FROM records_document_lines WHERE school_id = $1`, [schoolId]), /append-only/);
    await assert.rejects(db.query(`TRUNCATE records_stock_entries`), /append-only/);
  } finally {
    server.close();
    await db.end();
  }
});

test("the dashboard has a records screen, its script is served, and the entry screen is wired into the menu", () => {
  const root = path.join(__dirname, "..", "..");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(html, /id="recordsMenuItem"/);
  assert.match(html, /id="recordsView"[^>]*data-roles="owner admin bursar receptionist secretary storekeeper"/);
  assert.match(html, /id="recordsRoot"/);
  assert.match(html, /src="\/records\.js"/);
  const script = fs.readFileSync(path.join(root, "script.js"), "utf8");
  assert.match(script, /recordsView/);
  assert.match(script, /loadRecords\(\)/);
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /\["\/records\.js", "records\.js"\]/);
  assert.match(fs.readFileSync(path.join(root, "records.js"), "utf8"), /recordEntryForm/);
});
