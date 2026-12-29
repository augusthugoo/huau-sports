import { describe, expect, it } from "vitest";
import type { RankingCatalog, RankingSeries } from "../RankingsModel";
import { handleRankingsApi, RANKINGS_DRAFT_KEY, RANKINGS_PUBLISHED_KEY } from "./rankings";
const admin = { requireUser: async () => ({ id: "admin-test", name: "Admin Test", email: "test@example.invalid" }), isPlatformAdmin: async () => true };
const denied = { ...admin, isPlatformAdmin: async () => false };
const anonymous = { requireUser: async () => null, isPlatformAdmin: async () => false };

function mockEnv() {
  const objects = new Map<string, { body: string; etag: string }>();
  const reads: string[] = [], writes: string[] = [];
  let version = 0;
  const env = {
    HUAU_ASSETS: {
      async get(key: string) {
        reads.push(key);
        const value = objects.get(key);
        return value ? { etag: value.etag, async text() { return value.body; } } : null;
      },
      async put(key: string, body: string, config: { onlyIf: { etagMatches?: string; etagDoesNotMatch?: string } }) {
        const previous = objects.get(key);
        if (config.onlyIf.etagDoesNotMatch === "*" && previous) return null;
        if (config.onlyIf.etagMatches && config.onlyIf.etagMatches !== previous?.etag) return null;
        const etag = `e${++version}`;
        objects.set(key, { body, etag }); writes.push(key);
        return { etag };
      },
    },
    get HUAU_DB() { throw new Error("Rankings must not access D1"); },
  } as unknown as Env;
  return { env, reads, writes, objects };
}
const fixture = () => ({
  series: ["circuit-a", "circuit-b"].map(id => ({ id, name: id, season: "2027", divisions: [
    { id: "one", name: "A", entries: [{ name: "Jugador de prueba", points: 20, email: "private@example.invalid" }] },
    { id: "two", name: "B", entries: [] },
  ] })),
});
async function call(env: Env, path: string, method = "GET", body?: unknown, access = admin as Parameters<typeof handleRankingsApi>[3], origin?: string) {
  const headers = new Headers({ "content-type": "application/json" });
  if (origin) headers.set("origin", origin);
  const request = new Request(`https://huau.app${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const response = await handleRankingsApi(request, env, new URL(request.url), access);
  expect(response).not.toBeNull();
  const data = await response!.json() as { draftRevision: string | null; publishedRevision: string | null; series: RankingSeries | {id: string}[]; draft: RankingCatalog };
  return { status: response!.status, data, headers: response!.headers };
}
const base = "/api/platform/rankings";
const pub = "/api/public/rankings";

describe("manual ranking worker — no D1 reads", () => {
  it("requires platform administrator before any private read or write", async () => {
    const { env, reads, writes } = mockEnv();
    expect((await call(env, base, "GET", undefined, anonymous)).status).toBe(401);
    expect((await call(env, base, "GET", undefined, denied)).status).toBe(403);
    expect((await call(env, `${base}/draft`, "PUT", {}, denied)).status).toBe(403);
    expect((await call(env, `${base}/publish`, "POST", {}, denied)).status).toBe(403);
    expect(reads).toEqual([]); expect(writes).toEqual([]);
  });
  it("returns graceful empty public index and detail 404 without reading drafts", async () => {
    const { env, reads } = mockEnv();
    const response = await call(env, pub, "GET", undefined, anonymous);
    expect(response.status).toBe(200); expect(response.data.series).toEqual([]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await call(env, `${pub}/circuit-a`, "GET", undefined, anonymous)).status).toBe(404);
    expect(reads).toEqual([RANKINGS_PUBLISHED_KEY, RANKINGS_PUBLISHED_KEY]);
  });
  it("saves a private draft, publishes just one series, strips extras, and unpublishes independently", async () => {
    const { env, writes } = mockEnv();
    const draft = await call(env, `${base}/draft`, "PUT", { draftRevision: null, catalog: fixture() });
    expect(draft.status).toBe(200);
    const revision = draft.data.draftRevision;
    expect((await call(env, pub, "GET", undefined, anonymous)).data.series).toEqual([]);
    const publishA = await call(env, `${base}/publish`, "POST", { draftRevision: revision, publishedRevision: null, seriesId: "circuit-a", action: "publish" });
    expect(publishA.status).toBe(200);
    const list = await call(env, pub, "GET", undefined, anonymous);
    expect(list.data.series).toEqual([{ id: "circuit-a", name: "circuit-a", season: "2027", divisionCount: 1 }]);
    const detail = await call(env, `${pub}/circuit-a`, "GET", undefined, anonymous);
    expect((detail.data.series as RankingSeries).divisions).toEqual([{ id: "one", name: "A", entries: [{ name: "Jugador de prueba", points: 20 }] }]);
    expect(JSON.stringify(detail.data)).not.toContain("private@example.invalid");
    expect((await call(env, `${pub}/circuit-b`, "GET", undefined, anonymous)).status).toBe(404);
    const publishB = await call(env, `${base}/publish`, "POST", { draftRevision: revision, publishedRevision: publishA.data.publishedRevision, seriesId: "circuit-b", action: "publish" });
    expect(publishB.status).toBe(200);
    const unpublish = await call(env, `${base}/publish`, "POST", { draftRevision: revision, publishedRevision: publishB.data.publishedRevision, seriesId: "circuit-a", action: "unpublish" });
    expect(unpublish.status).toBe(200);
    expect(((await call(env, pub, "GET", undefined, anonymous)).data.series as {id: string}[]).map(item => item.id)).toEqual(["circuit-b"]);
    expect((await call(env, base)).data.draft.series).toHaveLength(2);
    expect(writes).toEqual([RANKINGS_DRAFT_KEY, RANKINGS_PUBLISHED_KEY, RANKINGS_PUBLISHED_KEY, RANKINGS_PUBLISHED_KEY]);
  });
  it("rejects stale draft/published revisions and cross-origin mutations", async () => {
    const { env, writes } = mockEnv();
    const first = await call(env, `${base}/draft`, "PUT", { draftRevision: null, catalog: fixture() });
    expect((await call(env, `${base}/draft`, "PUT", { draftRevision: null, catalog: { series: [] } })).status).toBe(409);
    expect((await call(env, `${base}/draft`, "PUT", { draftRevision: first.data.draftRevision, catalog: fixture() }, admin, "https://elsewhere.invalid")).status).toBe(403);
    expect((await call(env, `${base}/publish`, "POST", { draftRevision: "wrong", publishedRevision: null, seriesId: "circuit-a", action: "publish" })).status).toBe(409);
    const payload = { draftRevision: first.data.draftRevision, publishedRevision: null, seriesId: "circuit-a", action: "publish" };
    expect((await call(env, `${base}/publish`, "POST", payload)).status).toBe(200);
    expect((await call(env, `${base}/publish`, "POST", payload)).status).toBe(409);
    expect(writes).toHaveLength(2);
  });
  it("rejects malformed data and refuses empty publication", async () => {
    const { env, writes } = mockEnv();
    expect((await call(env, `${base}/draft`, "PUT", { draftRevision: null, catalog: { series: [{ id: "x", name: "" }] } })).status).toBe(400);
    const empty = await call(env, `${base}/draft`, "PUT", { draftRevision: null, catalog: { series: [] } });
    expect(empty.status).toBe(200);
    expect((await call(env, `${base}/publish`, "POST", { draftRevision: empty.data.draftRevision, publishedRevision: null, seriesId: "missing", action: "publish" })).status).toBe(400);
    expect(writes).toEqual([RANKINGS_DRAFT_KEY]);
  });
  it("distinguishes corrupt public storage from a genuinely empty catalog", async () => {
    const { env, objects } = mockEnv();
    objects.set(RANKINGS_PUBLISHED_KEY, { body: "bad json", etag: "broken" });
    expect((await call(env, pub, "GET", undefined, anonymous)).status).toBe(503);
  });
});
