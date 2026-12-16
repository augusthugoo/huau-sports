/** Rating-only edit: never repair memberships, registrations or payments. */
import { isAdminDuprRating } from "../AdminDuprRating";

export type TournamentRatings = {duprSingles:number;duprDoubles:number};
type RatingEdit = TournamentRatings & {expectedSingles:number;expectedDoubles:number};
type Result = {ok:true;ratings:TournamentRatings;changed:boolean}|{ok:false;code:"INVALID_DUPR_RATING"|"PLAYER_NOT_FOUND"|"DUPR_RATING_CHANGED_REFRESH";status:400|404|409};

function parseEdit(body: unknown): RatingEdit|null {
  if (!body || typeof body !== "object") return null;
  const b=body as Record<string,unknown>;
  if (!isAdminDuprRating(b.duprSingles) || !isAdminDuprRating(b.duprDoubles) ||
      typeof b.expectedSingles!=="number" || !Number.isFinite(b.expectedSingles) ||
      typeof b.expectedDoubles!=="number" || !Number.isFinite(b.expectedDoubles)) return null;
  return {duprSingles:b.duprSingles,duprDoubles:b.duprDoubles,expectedSingles:b.expectedSingles,expectedDoubles:b.expectedDoubles};
}

/** Only call after tournament admin authorization. Existing derived entries are
 * updated in place with the same individual / max-of-pair policy as legacy sync.
 * Never recreates an entry or modifies its members, status, groups or results. */
export async function saveTournamentProfileRatings(env:Env,tournamentId:string,profileId:string,body:unknown):Promise<Result> {
  const edit=parseEdit(body);
  if(!edit)return {ok:false,code:"INVALID_DUPR_RATING",status:400};
  const ratings={duprSingles:edit.duprSingles,duprDoubles:edit.duprDoubles};
  const current=await env.HUAU_DB.prepare(`SELECT dupr_singles as duprSingles,dupr_doubles as duprDoubles,version FROM tournament_player_profiles WHERE id=? AND tournament_id=?`).bind(profileId,tournamentId).first<TournamentRatings & {version:number}>();
  if(!current)return {ok:false,code:"PLAYER_NOT_FOUND",status:404};
  if(current.duprSingles===ratings.duprSingles && current.duprDoubles===ratings.duprDoubles)return {ok:true,ratings,changed:false};
  if(current.duprSingles!==edit.expectedSingles || current.duprDoubles!==edit.expectedDoubles)return {ok:false,code:"DUPR_RATING_CHANGED_REFRESH",status:409};
  const stamp=Math.floor(Date.now()/1000),nextVersion=current.version+1;
  const results=await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`UPDATE tournament_player_profiles SET dupr_singles=?,dupr_doubles=?,updated_at=?,version=version+1 WHERE id=? AND tournament_id=? AND version=?`).bind(ratings.duprSingles,ratings.duprDoubles,stamp,profileId,tournamentId,current.version),
    env.HUAU_DB.prepare(`WITH target AS (
      SELECT e.id, CASE WHEN e.source_kind='legacy_player' THEN p.dupr_singles ELSE MAX(p.dupr_doubles,partner.dupr_doubles) END AS rating
      FROM tournament_player_profiles p
      JOIN tournament_player_categories pc ON pc.player_profile_id=p.id
      JOIN tournament_categories tc ON tc.id=pc.category_id AND tc.tournament_id=p.tournament_id
      JOIN tournament_entries e ON e.category_id=pc.category_id
      LEFT JOIN tournament_player_profiles partner ON partner.id=pc.partner_profile_id AND partner.tournament_id=p.tournament_id
      LEFT JOIN tournament_player_categories reciprocal ON reciprocal.player_profile_id=partner.id AND reciprocal.category_id=pc.category_id
      WHERE p.id=? AND p.tournament_id=? AND p.version=? AND p.dupr_singles=? AND p.dupr_doubles=?
        AND e.status='confirmed' AND p.player_status='confirmed'
        AND ((e.source_kind='legacy_player' AND e.entry_type='individual' AND e.source_key=p.id)
          OR (e.source_kind='legacy_pair' AND e.entry_type='pair' AND partner.player_status='confirmed' AND reciprocal.partner_profile_id=p.id AND e.source_key=CASE WHEN p.id<partner.id THEN p.id||':'||partner.id ELSE partner.id||':'||p.id END))
    ) UPDATE tournament_entries SET seed_rating=(SELECT rating FROM target WHERE target.id=tournament_entries.id),updated_at=?,version=version+1
      WHERE id IN (SELECT id FROM target) AND seed_rating IS NOT (SELECT rating FROM target WHERE target.id=tournament_entries.id)`)
      .bind(profileId,tournamentId,nextVersion,ratings.duprSingles,ratings.duprDoubles,stamp),
    env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM tournament_player_profiles WHERE id=? AND tournament_id=? AND version=? AND dupr_singles=? AND dupr_doubles=?)`)
      .bind(stamp,tournamentId,profileId,tournamentId,nextVersion,ratings.duprSingles,ratings.duprDoubles),
  ]);
  if(Number(results[0]?.meta?.changes??0)!==1)return {ok:false,code:"DUPR_RATING_CHANGED_REFRESH",status:409};
  return {ok:true,ratings,changed:true};
}
