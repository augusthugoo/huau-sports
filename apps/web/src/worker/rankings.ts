import { emptyRankingCatalog, MAX_RANKING_BYTES, publicRankingCatalog, rankingCatalogsEqual, checkRankingCatalog, validateRankingCatalog, type RankingCatalog } from "../RankingsModel";
import { rankingCoverExists, rankingCoverResponse, uploadRankingCover } from "./ranking-cover";

type AccessHelpers = {
  requireUser: (request: Request, env: Env) => Promise<{ id: string; name: string; email: string } | null>;
  isPlatformAdmin: (userId: string, email: string, env: Env) => Promise<boolean>;
};
export const RANKINGS_DRAFT_KEY = "rankings/v1/draft.json";
export const RANKINGS_PUBLISHED_KEY = "rankings/v1/published.json";
type StoredCatalog = { version: 1; catalog: RankingCatalog; updatedAt: number; publishedDates?: Record<string, number> };
type Snapshot = { value: StoredCatalog; revision: string | null };
const initialValue = (): StoredCatalog => ({ version: 1, catalog: emptyRankingCatalog(), updatedAt: 0 });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const fail = (code: string, status: number) => json({ ok: false, code }, status);

async function snapshot(env: Env, key: string): Promise<Snapshot> {
  const object = await env.HUAU_ASSETS.get(key);
  if (!object) return { value: initialValue(), revision: null };
  const stored = JSON.parse(await object.text()) as Partial<StoredCatalog>;
  const catalog = validateRankingCatalog(stored.catalog);
  if (stored.version !== 1 || !catalog || typeof stored.updatedAt !== "number" || !Number.isFinite(stored.updatedAt)) throw new Error("Invalid ranking snapshot");
  const updatedAt = stored.updatedAt;
  const publishedDates = Object.fromEntries(catalog.series.map(item => {
    const date = stored.publishedDates && Object.hasOwn(stored.publishedDates, item.id) ? stored.publishedDates[item.id] : updatedAt;
    return [item.id, typeof date === "number" && Number.isFinite(date) ? date : updatedAt];
  }));
  return { value: { version: 1, catalog, updatedAt, publishedDates }, revision: object.etag };
}

async function conditionalWrite(env: Env, key: string, value: StoredCatalog, revision: string | null) {
  return env.HUAU_ASSETS.put(key, JSON.stringify(value), {
    onlyIf: revision === null ? { etagDoesNotMatch: "*" } : { etagMatches: revision },
    httpMetadata: { contentType: "application/json" },
  });
}

/** Bound the request body before parsing; a malformed payload can never overwrite a saved catalog. */
async function readInput(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return null;
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (!Number.isFinite(declaredLength) || declaredLength > MAX_RANKING_BYTES + 1024 || !request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_RANKING_BYTES + 1024) {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  } finally { reader.releaseLock(); }
}

const validRevision = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && /^[a-zA-Z0-9-]{1,128}$/.test(value));

export async function handleRankingsApi(request: Request, env: Env, url: URL, access: AccessHelpers): Promise<Response | null> {
  const path = url.pathname;
  const publicCover = path.match(/^\/api\/public\/rankings\/([a-zA-Z0-9_-]{1,64})\/cover\/([0-9a-f]{64})$/);
  const adminUpload = path.match(/^\/api\/platform\/rankings\/([a-zA-Z0-9_-]{1,64})\/cover$/);
  const adminCover = path.match(/^\/api\/platform\/rankings\/([a-zA-Z0-9_-]{1,64})\/cover\/([0-9a-f]{64})$/);
  if (publicCover) {
    if (request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
    try {
      const published = await snapshot(env, RANKINGS_PUBLISHED_KEY);
      const series = published.value.catalog.series.find(item => item.id === publicCover[1]);
      if (!series?.coverId || series.coverId !== publicCover[2]) return fail("RANKING_NOT_FOUND", 404);
      return (await rankingCoverResponse(env, series.id, series.coverId)) ?? fail("RANKING_NOT_FOUND", 404);
    } catch { return fail("RANKINGS_UNAVAILABLE", 503); }
  }
  const publicSeries = path.match(/^\/api\/public\/rankings\/([a-zA-Z0-9_-]{1,64})$/);
  if (path === "/api/public/rankings" || publicSeries) {
    if (request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
    try {
      const published = await snapshot(env, RANKINGS_PUBLISHED_KEY);
      if (publicSeries) {
        const series = published.value.catalog.series.find(item => item.id === publicSeries[1]);
        return series ? json({ ok: true, series, publishedAt: published.value.publishedDates?.[series.id] ?? published.value.updatedAt }) : fail("RANKING_NOT_FOUND", 404);
      }
      return json({ ok: true, series: published.value.catalog.series.map(({ id, name, season, divisions, coverId }) => ({ id, name, season, divisionCount: divisions.length, ...(coverId ? { coverId } : {}) })), publishedAt: published.value.updatedAt });
    } catch {
      return fail("RANKINGS_UNAVAILABLE", 503);
    }
  }
  if (!adminUpload && !adminCover && ![ "/api/platform/rankings", "/api/platform/rankings/draft", "/api/platform/rankings/publish" ].includes(path)) return null;
  const user = await access.requireUser(request, env);
  if (!user) return fail("UNAUTHENTICATED", 401);
  if (!(await access.isPlatformAdmin(user.id, user.email, env))) return fail("FORBIDDEN", 403);

  try {
    if (adminCover) {
      if (request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
      return (await rankingCoverResponse(env, adminCover[1]!, adminCover[2]!)) ?? fail("RANKING_NOT_FOUND", 404);
    }
    if (path === "/api/platform/rankings" && request.method === "GET") {
      const [draft, published] = await Promise.all([snapshot(env, RANKINGS_DRAFT_KEY), snapshot(env, RANKINGS_PUBLISHED_KEY)]);
      return json({ ok: true, draft: draft.value.catalog, draftRevision: draft.revision,
        publishedRevision: published.revision, publishedAt: published.value.updatedAt, publishedCatalog: published.value.catalog,
        hasUnpublishedChanges: !rankingCatalogsEqual(publicRankingCatalog(draft.value.catalog), published.value.catalog) });
    }

    if (request.headers.get("origin") && request.headers.get("origin") !== url.origin) return fail("FORBIDDEN", 403);
    if (adminUpload) {
      if (request.method !== "PUT") return fail("METHOD_NOT_ALLOWED", 405);
      const result = await uploadRankingCover(request, env, adminUpload[1]!);
      return "coverId" in result ? json({ ok: true, coverId: result.coverId }) : fail(result.code, result.status);
    }
    if (path === "/api/platform/rankings/draft" && request.method === "PUT") {
      const input = await readInput(request);
      if (!input) return fail("RANKINGS_REQUEST_INVALID", 400);
      if (!validRevision(input.draftRevision)) return fail("RANKINGS_REVISION_INVALID", 400);
      const checked = checkRankingCatalog(input.catalog);
      if (!checked.ok) return json({ ok: false, code: "RANKINGS_INVALID", issue: checked.issue }, 400);
      const catalog = checked.value;
      const references = catalog.series.filter(item => item.coverId !== undefined);
      if (!(await Promise.all(references.map(item => rankingCoverExists(env, item.id, item.coverId!)))).every(Boolean)) return fail("RANKINGS_COVER_MISSING", 400);
      const written = await conditionalWrite(env, RANKINGS_DRAFT_KEY, { version: 1, catalog, updatedAt: Date.now() }, input.draftRevision);
      if (!written) return fail("RANKINGS_STALE", 409);
      return json({ ok: true, catalog, draftRevision: written.etag });
    }

    if (path === "/api/platform/rankings/publish" && request.method === "POST") {
      const input = await readInput(request);
      if (!input) return fail("RANKINGS_REQUEST_INVALID", 400);
      if (!validRevision(input.draftRevision) || !validRevision(input.publishedRevision)) return fail("RANKINGS_REVISION_INVALID", 400);
      if (typeof input.seriesId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.seriesId) ||
          (input.action !== "publish" && input.action !== "unpublish")) return fail("RANKINGS_INVALID", 400);
      const [draft, published] = await Promise.all([snapshot(env, RANKINGS_DRAFT_KEY), snapshot(env, RANKINGS_PUBLISHED_KEY)]);
      if (draft.revision !== input.draftRevision || published.revision !== input.publishedRevision) return fail("RANKINGS_STALE", 409);
      const seriesId = input.seriesId;
      let series = published.value.catalog.series.filter(item => item.id !== seriesId);
      const publishedDates = Object.fromEntries(series.map(item => [item.id, published.value.publishedDates?.[item.id] ?? published.value.updatedAt]));
      const publishedAt = Date.now();
      if (input.action === "publish") {
        const selected = publicRankingCatalog(draft.value.catalog).series.find(item => item.id === seriesId);
        if (!selected) return fail("RANKINGS_EMPTY", 400);
        if (selected.coverId && !(await rankingCoverExists(env, selected.id, selected.coverId))) return fail("RANKINGS_COVER_MISSING", 400);
        // Keep unrelated series exactly as published; publishing one must not expose other drafts.
        const previousIndex = published.value.catalog.series.findIndex(item => item.id === seriesId);
        series = [...series];
        series.splice(previousIndex < 0 ? series.length : previousIndex, 0, selected);
        Object.defineProperty(publishedDates, seriesId, { value: publishedAt, enumerable: true, configurable: true, writable: true });
      } else if (series.length === published.value.catalog.series.length) {
        return fail("RANKING_NOT_FOUND", 404);
      }
      const checked = checkRankingCatalog({ series });
      if (!checked.ok) return json({ ok: false, code: "RANKINGS_INVALID", issue: checked.issue }, 400);
      const catalog = checked.value;
      const written = await conditionalWrite(env, RANKINGS_PUBLISHED_KEY, { version: 1, catalog, updatedAt: publishedAt, publishedDates }, input.publishedRevision);
      if (!written) return fail("RANKINGS_STALE", 409);
      return json({ ok: true, publishedRevision: written.etag, publishedAt, publishedCatalog: catalog });
    }
    return fail("METHOD_NOT_ALLOWED", 405);
  } catch {
    return fail("RANKINGS_UNAVAILABLE", 503);
  }
}
