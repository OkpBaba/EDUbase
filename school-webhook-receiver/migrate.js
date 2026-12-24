// Applies schema.sql and every file in migrations/ once, in order.  Usage: npm run migrate
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
require("dotenv").config();
const { sslFor } = require("./db-ssl");

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing DATABASE_URL");
  const files = [
    "schema.sql",
    ...fs.readdirSync(path.join(__dirname, "migrations")).filter((f) => f.endsWith(".sql")).sort()
      .map((f) => `migrations/${f}`),
  ];
  const client = new Client({ connectionString: url, ssl: sslFor(url) });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
    );
    const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      await client.query(fs.readFileSync(path.join(__dirname, file), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      console.log(`Applied ${file}`);
    }
    console.log("Database is up to date.");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err.message);
  process.exit(1);
});
