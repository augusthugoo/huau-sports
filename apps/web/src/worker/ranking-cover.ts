import { MAX_RANKING_COVER_BYTES, RANKING_COVER_TYPES } from "../RankingsModel";
type CoverType = typeof RANKING_COVER_TYPES[number];
export const rankingCoverKey = (seriesId: string, coverId: string) => `rankings/v1/covers/${seriesId}/${coverId}`;
export const isRankingCoverType = (value: unknown): value is CoverType =>
  typeof value === "string" && (RANKING_COVER_TYPES as readonly string[]).includes(value);
const signature = (bytes: Uint8Array, start: number, expected: readonly number[]) =>
  expected.every((value, index) => bytes[start + index] === value);
const ascii = (bytes: Uint8Array, start: number, expected: string) =>
  signature(bytes, start, Array.from(expected, character => character.charCodeAt(0)));
const validDimensions = (width: number, height: number) =>
  width > 0 && height > 0 && width <= 6000 && height <= 6000 && width * height <= 25_000_000;
/** Check raster signatures and declared dimensions; do not trust the upload MIME alone. */
export function validateRankingCoverBytes(bytes: Uint8Array, type: CoverType): boolean {
  if (!bytes.length || bytes.length > MAX_RANKING_COVER_BYTES) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === "image/png") {
    return bytes.length >= 33 && signature(bytes, 0, [137,80,78,71,13,10,26,10]) &&
      view.getUint32(8) === 13 && ascii(bytes, 12, "IHDR") &&
      validDimensions(view.getUint32(16), view.getUint32(20));
  }
  if (type === "image/jpeg") {
    if (bytes.length < 12 || !signature(bytes, 0, [255,216,255])) return false;
    let cursor = 2;
    while (cursor + 4 <= bytes.length) {
      if (bytes[cursor++] !== 255) return false;
      while (bytes[cursor] === 255) cursor++;
      const marker = bytes[cursor++];
      if (marker === undefined || marker === 0 || marker === 218 || marker === 217 || cursor + 2 > bytes.length) return false;
      const length = view.getUint16(cursor);
      if (length < 2 || cursor + length > bytes.length) return false;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)) {
        return length >= 8 && validDimensions(view.getUint16(cursor + 5), view.getUint16(cursor + 3));
      }
      cursor += length;
    }
    return false;
  }
  if (bytes.length < 25 || !ascii(bytes, 0, "RIFF") || !ascii(bytes, 8, "WEBP") ||
      view.getUint32(4, true) + 8 !== bytes.length || view.getUint32(16, true) + 20 > bytes.length) return false;
  const chunkLength = view.getUint32(16,true);
  if (ascii(bytes, 12, "VP8X")) {
    if (chunkLength < 10 || bytes.length < 30 || ((bytes[20] ?? 0) & 2)) return false;
    const uint24 = (offset: number) => (bytes[offset] ?? 0) + ((bytes[offset + 1] ?? 0) << 8) + ((bytes[offset + 2] ?? 0) << 16);
    return validDimensions(uint24(24) + 1, uint24(27) + 1);
  }
  if (ascii(bytes, 12, "VP8L") && chunkLength >= 5 && bytes[20] === 47) {
    const bits = view.getUint32(21, true);
    return validDimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  return ascii(bytes, 12, "VP8 ") && chunkLength >= 10 && bytes.length >= 30 &&
    signature(bytes, 23, [157,1,42]) && validDimensions(view.getUint16(26,true)&0x3fff,view.getUint16(28,true)&0x3fff);
}
async function readCoverBytes(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (!request.body || !Number.isFinite(declared) || declared > MAX_RANKING_COVER_BYTES) return null;
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RANKING_COVER_BYTES) { await reader.cancel(); return null; }
      chunks.push(chunk.value);
    }
    if (!size) return null;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch { return null; }
  finally { reader.releaseLock(); }
}
export async function uploadRankingCover(request: Request, env: Env, seriesId: string) {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!isRankingCoverType(type)) return { code: "RANKINGS_COVER_TYPE", status: 415 } as const;
  const bytes = await readCoverBytes(request);
  if (!bytes) return { code: "RANKINGS_COVER_SIZE", status: 413 } as const;
  if (!validateRankingCoverBytes(bytes, type)) return { code: "RANKINGS_COVER_INVALID", status: 400 } as const;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const coverId = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  await env.HUAU_ASSETS.put(rankingCoverKey(seriesId, coverId), bytes, {
    onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: type },
  });
  return { coverId };
}
export async function rankingCoverExists(env: Env, seriesId: string, coverId: string) {
  const object = await env.HUAU_ASSETS.head(rankingCoverKey(seriesId, coverId));
  return !!object && object.size > 0 && object.size <= MAX_RANKING_COVER_BYTES && isRankingCoverType(object.httpMetadata?.contentType);
}
export async function rankingCoverResponse(env: Env, seriesId: string, coverId: string): Promise<Response | null> {
  const object = await env.HUAU_ASSETS.get(rankingCoverKey(seriesId, coverId));
  const type = object?.httpMetadata?.contentType;
  if (!object || !isRankingCoverType(type) || object.size <= 0 || object.size > MAX_RANKING_COVER_BYTES) return null;
  return new Response(object.body, { headers: {
    "content-type": type, "content-length": String(object.size),
    "cache-control": "no-store", "x-content-type-options": "nosniff",
  } });
}
