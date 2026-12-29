const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const PHOTO_TYPES = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

function parsePhoto(value) {
  if (value === undefined || value === null || value === "") return { value: null };
  if (typeof value !== "string") return { error: "Passport photo must be a JPG, PNG or WebP image" };
  const match = value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return { error: "Passport photo must be a JPG, PNG or WebP image" };
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > MAX_PHOTO_BYTES) return { error: "Passport photo must be no larger than 2 MB" };
  if (!bytes.length) return { error: "Passport photo is empty" };
  const signature = bytes.subarray(0, 12);
  const validSignature =
    match[1] === "image/jpeg" && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff ||
    match[1] === "image/png" && signature.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
    match[1] === "image/webp" && signature.subarray(0, 4).toString("ascii") === "RIFF" && signature.subarray(8, 12).toString("ascii") === "WEBP";
  if (!validSignature) return { error: "Passport photo content does not match its image type" };
  return { value: { dataUrl: value, mimeType: match[1], bytes, extension: PHOTO_TYPES.get(match[1]) } };
}

async function storePhoto({ dataUrl, mimeType, extension, schoolId, recordType, recordId }) {
  const uploadUrl = (process.env.PHOTO_STORAGE_UPLOAD_URL || "").trim();
  if (!uploadUrl) return dataUrl;
  const response = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(process.env.PHOTO_STORAGE_AUTH_TOKEN
        ? { authorization: `Bearer ${process.env.PHOTO_STORAGE_AUTH_TOKEN}` }
        : {}),
    },
    body: JSON.stringify({
      data_url: dataUrl,
      mime_type: mimeType,
      extension,
      school_id: schoolId,
      record_type: recordType,
      record_id: recordId,
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || typeof result.url !== "string" || !/^https?:\/\//.test(result.url)) {
    throw new Error("Photo storage rejected the upload");
  }
  return result.url;
}

module.exports = { MAX_PHOTO_BYTES, parsePhoto, storePhoto };
