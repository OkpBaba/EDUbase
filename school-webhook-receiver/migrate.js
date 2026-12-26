const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
require("dotenv").config();

const databaseUrl = process.env.DATABASE_URL;
const defaultSchoolAdminKey = process.env.DEFAULT_SCHOOL_ADMIN_API_KEY;

if (!databaseUrl) {
  console.error("Missing DATABASE_URL.");
  process.exit(1);
}

if (!defaultSchoolAdminKey) {
  console.error("Missing DEFAULT_SCHOOL_ADMIN_API_KEY.");
  process.exit(1);
}

const isHostedPostgres =
  databaseUrl.includes("render.com") ||
  databaseUrl.includes("sslmode=require") ||
  process.env.NODE_ENV === "production";

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: isHostedPostgres ? { rejectUnauthorized: false } : false,
});

async function run() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS edubase_schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const migrationFiles = [
    "schema.sql",
    ...fs.readdirSync(path.join(__dirname, "migrations"))
      .filter((name) => /^\d+.*\.sql$/.test(name))
      .sort()
      .map((name) => path.join("migrations", name)),
  ];

  for (const file of migrationFiles) {
    const name = file.replace(/\\/g, "/");
    const { rows } = await pool.query(
      "SELECT 1 FROM edubase_schema_migrations WHERE name = $1",
      [name]
    );
    if (rows.length) continue;

    const sql = fs.readFileSync(path.join(__dirname, file), "utf8");
    await pool.query(sql);
    await pool.query(
      "INSERT INTO edubase_schema_migrations (name) VALUES ($1)",
      [name]
    );
    console.log(`Applied database migration: ${name}`);
  }

  const adminKeyHash = `sha256:${crypto
    .createHash("sha256")
    .update(defaultSchoolAdminKey, "utf8")
    .digest("hex")}`;
  const { rowCount } = await pool.query(
    "UPDATE schools SET admin_api_key_hash = $1 WHERE slug = 'default'",
    [adminKeyHash]
  );
  if (rowCount !== 1) {
    throw new Error("Could not configure the default school's admin key.");
  }
}

run()
  .catch((err) => {
    console.error("Database migration failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
