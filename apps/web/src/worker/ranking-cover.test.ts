import { describe, expect, it } from "vitest";
import { handleRankingsApi, RANKINGS_DRAFT_KEY, RANKINGS_PUBLISHED_KEY } from "./rankings";
import { validateRankingCoverBytes, rankingCoverKey } from "./ranking-cover";
import { MAX_RANKING_COVER_BYTES, type RankingCatalog } from "../RankingsModel";

const fromB64 = (data: string) => Uint8Array.from(atob(data), c => c.charCodeAt(0));
const red = fromB64("iVBORw0KGgoAAAANSUhEUgAAABQAAAAeCAIAAACjcKk8AAAAIElEQVR4nGP8z0A+YKJA76jmUc2jmkc1j2oe1TzoNQMA+94BO5btZbgAAAAASUVORK5CYII=");
const blue = fromB64("iVBORw0KGgoAAAANSUhEUgAAABQAAAAeCAIAAACjcKk8AAAAIklEQVR4nGNkYPjPQC5gIlvnqOZRzaOaRzWPah7VPAQ0AwD54AE7423qbAAAAABJRU5ErkJggg==");
const webp = fromB64("UklGRkoAAABXRUJQVlA4ID4AAAAwAwCdASoUAB4APm00lkekIyIhKAgAgA2JZQDLWoAAQFBQAP74bjP/5HH/5HH/5HH/yOP9SMMXNglbDAAAAA==");
const jpeg = fromB64("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAeABQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDiqKKK+aPjwooooAKKKKACiiigD//Z");
const admin = { requireUser: async () => ({ id: "admin", name: "QA", email: "admin@example.invalid" }), isPlatformAdmin: async () => true };
const denied = { ...admin, isPlatformAdmin: async () => false };
const anonymous = { requireUser: async () => null, isPlatformAdmin: async () => false };
type Access = Parameters<typeof handleRankingsApi>[3];
const base = "/api/platform/rankings", pub = "/api/public/rankings";
const legacy: RankingCatalog = { series: ["a","b"].map(id => ({id,name:id,season:"2027",divisions:[{id:"d",name:"A",entries:[{name:"Ficticio",points:20}]}]})) };
function mockEnv() {
  type Stored = { bytes: Uint8Array<ArrayBuffer>; etag: string; httpMetadata: {contentType: string} };
  const objects = new Map<string,Stored>(), reads: string[] = [], writes: string[] = [];
  let revision = 0;
  const set = (key: string, bytes: string | Uint8Array<ArrayBuffer>, type: string) => {
    const value: Stored = { bytes: typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes), etag: `etag-${++revision}`, httpMetadata:{contentType:type} };
    objects.set(key,value); return value;
  };
  const draft = set(RANKINGS_DRAFT_KEY,JSON.stringify({version:1,catalog:legacy,updatedAt:123}), "application/json");
  const published = set(RANKINGS_PUBLISHED_KEY,JSON.stringify({version:1,catalog:legacy,updatedAt:123}), "application/json");
  const env = { HUAU_ASSETS: {
    async get(key: string) { reads.push(key); const value = objects.get(key); return value ? { ...value, size:value.bytes.byteLength, body:new Uint8Array(value.bytes), async text(){return new TextDecoder().decode(value.bytes);} } : null; },
    async head(key: string) { reads.push(key); const value=objects.get(key); return value ? {...value,size:value.bytes.byteLength} : null; },
    async put(key: string, body: string | Uint8Array<ArrayBuffer>, options: { onlyIf: {etagDoesNotMatch?: string; etagMatches?: string}; httpMetadata:{contentType:string} }) {
      const old=objects.get(key);
      if (old && options.onlyIf.etagDoesNotMatch==="*") return null;
      if (options.onlyIf.etagMatches && options.onlyIf.etagMatches!==old?.etag) return null;
      writes.push(key); return set(key,body,options.httpMetadata.contentType);
    },
  },get HUAU_DB(){throw new Error("D1 must not be accessed");} } as unknown as Env;
  return { env, reads, writes, objects, draftRevision:draft.etag, publishedRevision:published.etag };
}
async function raw(env: Env,path: string,method="GET",body?: BodyInit, access:Access=admin,type="application/json", origin?:string) {
  const headers=new Headers({"content-type":type}); if (origin) headers.set("origin",origin);
  const request=new Request("https://huau.app"+path,{method,headers,...(body!==undefined?{body}:{})});
  const response=await handleRankingsApi(request,env,new URL(request.url),access);
  expect(response).not.toBeNull(); return response!;
}
async function call(env: Env,path:string,method="GET",body?:unknown,status=200,access:Access=admin) {
  const response=await raw(env,path,method,body===undefined?undefined:JSON.stringify(body),access);
  expect(response.status).toBe(status);
  return await response.json() as { draft:RankingCatalog; draftRevision:string; publishedRevision:string; series:unknown; code?:string };
}
async function upload(env:Env,bytes:Uint8Array<ArrayBuffer>) {
  const r=await raw(env,base+"/a/cover","PUT",bytes,admin,"image/png"); expect(r.status).toBe(200);
  const {coverId}=await r.json() as {coverId:string}; expect(coverId).toMatch(/^[0-9a-f]{64}$/); return coverId;
}
const coverPath=(id:string,hash:string,privateRoute=false)=>`${privateRoute?base:pub}/${id}/cover/${hash}`;
describe("ranking cover raster validation",()=>{
  it("accepts small actual JPEG, PNG and WebP images; rejects MIME spoofing",()=>{
    expect(validateRankingCoverBytes(red,"image/png")).toBe(true);
    expect(validateRankingCoverBytes(jpeg,"image/jpeg")).toBe(true);
    expect(validateRankingCoverBytes(webp,"image/webp")).toBe(true);
    expect(validateRankingCoverBytes(red,"image/jpeg")).toBe(false);
    expect(validateRankingCoverBytes(webp,"image/png")).toBe(false);
    expect(validateRankingCoverBytes(new TextEncoder().encode("<svg/>"),"image/png")).toBe(false);
  });
  it("rejects oversized bytes, excessive dimensions, and truncated headers",()=>{
    const big=new Uint8Array(red); new DataView(big.buffer).setUint32(16,7000);
    expect(validateRankingCoverBytes(big,"image/png")).toBe(false);
    expect(validateRankingCoverBytes(new Uint8Array(MAX_RANKING_COVER_BYTES+1),"image/png")).toBe(false);
    expect(validateRankingCoverBytes(red.slice(0,15),"image/png")).toBe(false);
    expect(validateRankingCoverBytes(jpeg.slice(0,15),"image/jpeg")).toBe(false);
    expect(validateRankingCoverBytes(webp.slice(0,15),"image/webp")).toBe(false);
  });
});
describe("ranking cover and notes — legacy snapshots, private staging, independent publication",()=>{
  it("reads old draft and published catalogs without writes or changes",async()=>{
    const {env,writes,draftRevision,publishedRevision}=mockEnv(); const state=await call(env,base);
    expect(state.draft).toEqual(legacy); expect(state.draftRevision).toBe(draftRevision); expect(state.publishedRevision).toBe(publishedRevision);
    expect((await call(env,pub+"/a","GET",undefined,200,anonymous)).series).toEqual(legacy.series[0]); expect(writes).toEqual([]);
  });
  it("checks authority, cross-origin guard, MIME, bytes and bounded body before storage",async()=>{
    const {env,writes}=mockEnv();
    expect((await raw(env,base+"/a/cover","PUT",red,anonymous,"image/png")).status).toBe(401);
    expect((await raw(env,base+"/a/cover","PUT",red,denied,"image/png")).status).toBe(403);
    expect((await raw(env,base+"/a/cover","PUT",red,admin,"image/png","https://outside.invalid")).status).toBe(403);
    expect((await raw(env,base+"/a/cover","PUT",red,admin,"image/svg+xml")).status).toBe(415);
    expect((await raw(env,base+"/a/cover","PUT",red,admin,"image/jpeg")).status).toBe(400);
    expect((await raw(env,base+"/a/cover","PUT",new Uint8Array(MAX_RANKING_COVER_BYTES+1),admin,"image/png")).status).toBe(413);
    expect(writes).toHaveLength(0);
  });
  it("stages immutable bytes privately and verifies ownership of references",async()=>{
    const {env,writes,draftRevision}=mockEnv(); const coverId=await upload(env,red);
    expect(await upload(env,red)).toBe(coverId); expect(writes).toEqual([rankingCoverKey("a",coverId)]);
    expect((await raw(env,coverPath("a",coverId,true),"GET",undefined,anonymous)).status).toBe(401);
    expect((await raw(env,coverPath("a",coverId,true),"GET",undefined,denied)).status).toBe(403);
    expect((await raw(env,coverPath("a",coverId,true))).status).toBe(200);
    expect((await raw(env,coverPath("a",coverId),"GET",undefined,anonymous)).status).toBe(404);
    const wrong={series:[legacy.series[0],{...legacy.series[1],coverId}]};
    expect((await call(env,base+"/draft","PUT",{draftRevision,catalog:wrong},400)).code).toBe("RANKINGS_COVER_MISSING");
    expect((await call(env,base)).draft).toEqual(legacy);
  });
  it("keeps old public covers/notes until publish, revokes replaced/unpublished references and preserves other series",async()=>{
    const {env,draftRevision,publishedRevision}=mockEnv(); const oldCover=await upload(env,red);
    const notes="Reglamento: primera línea\n\nSegunda línea literal <b>texto</b>.";
    const draft=await call(env,base+"/draft","PUT",{draftRevision,catalog:{series:[{...legacy.series[0],coverId:oldCover,notes},legacy.series[1]]}});
    expect((await call(env,pub+"/a","GET",undefined,200,anonymous)).series).toEqual(legacy.series[0]);
    expect((await raw(env,coverPath("a",oldCover),"GET",undefined,anonymous)).status).toBe(404);
    const p1=await call(env,base+"/publish","POST",{draftRevision:draft.draftRevision,publishedRevision,seriesId:"a",action:"publish"});
    expect((await call(env,pub,"GET",undefined,200,anonymous)).series).toEqual([{id:"a",name:"a",season:"2027",divisionCount:1,coverId:oldCover},{id:"b",name:"b",season:"2027",divisionCount:1}]);
    expect((await call(env,pub+"/a","GET",undefined,200,anonymous)).series).toMatchObject({coverId:oldCover,notes});
    const image=await raw(env,coverPath("a",oldCover),"GET",undefined,anonymous);
    expect(image.status).toBe(200);expect(image.headers.get("content-type")).toBe("image/png");expect(image.headers.get("cache-control")).toBe("no-store");expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(red);
    const newCover=await upload(env,blue);
    const d2=await call(env,base+"/draft","PUT",{draftRevision:draft.draftRevision,catalog:{series:[{...legacy.series[0],coverId:newCover,notes:"Nuevo reglamento"},legacy.series[1]]}});
    expect((await call(env,pub+"/a","GET",undefined,200,anonymous)).series).toMatchObject({coverId:oldCover,notes});
    expect((await raw(env,coverPath("a",newCover),"GET",undefined,anonymous)).status).toBe(404);
    expect((await raw(env,coverPath("a",oldCover),"GET",undefined,anonymous)).status).toBe(200);
    const p2=await call(env,base+"/publish","POST",{draftRevision:d2.draftRevision,publishedRevision:p1.publishedRevision,seriesId:"a",action:"publish"});
    expect((await raw(env,coverPath("a",oldCover),"GET",undefined,anonymous)).status).toBe(404);
    expect((await raw(env,coverPath("a",newCover),"GET",undefined,anonymous)).status).toBe(200);
    expect((await call(env,pub+"/b","GET",undefined,200,anonymous)).series).toEqual(legacy.series[1]);
    const p3=await call(env,base+"/publish","POST",{draftRevision:d2.draftRevision,publishedRevision:p2.publishedRevision,seriesId:"a",action:"unpublish"});
    expect((await raw(env,coverPath("a",newCover),"GET",undefined,anonymous)).status).toBe(404);
    expect((await raw(env,coverPath("a",newCover,true))).status).toBe(200);
    const d3=await call(env,base+"/draft","PUT",{draftRevision:d2.draftRevision,catalog:legacy});
    await call(env,base+"/publish","POST",{draftRevision:d3.draftRevision,publishedRevision:p3.publishedRevision,seriesId:"a",action:"publish"});
    expect((await call(env,pub+"/a","GET",undefined,200,anonymous)).series).toEqual(legacy.series[0]);
    expect((await raw(env,coverPath("a",newCover),"GET",undefined,anonymous)).status).toBe(404);
  });
});
