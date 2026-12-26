function sslFor(url) {
  const hosted = url.includes("render.com") || url.includes("sslmode=require") || process.env.NODE_ENV === "production";
  return hosted ? { rejectUnauthorized: false } : false;
}
module.exports = { sslFor };
