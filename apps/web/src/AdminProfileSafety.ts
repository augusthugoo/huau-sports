/** Preserve the ID supplied by the administrator, stripping only outer whitespace.
 * A blank field explicitly clears the ID; it does not change either rating. */
export function normalizeAdminDuprId(value: unknown): {ok:true;value:string|null}|{ok:false} {
  if (typeof value!=="string") return {ok:false};
  const trimmed=value.trim();
  if (!trimmed) return {ok:true,value:null};
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(trimmed)) return {ok:false};
  return {ok:true,value:trimmed};
}

/** Bind tournament, excluded profile (or empty string), proposed ID. Includes
 * linked accounts with an active registration even when their setup was removed. */
export const MANUAL_DUPR_CONFLICT_SQL = `SELECT 1 FROM tournament_player_profiles p
 JOIN organization_people op ON op.id=p.organization_person_id LEFT JOIN user_profiles up ON up.user_id=op.user_id
 WHERE p.tournament_id=? AND p.id<>? AND UPPER(TRIM(CASE WHEN op.user_id IS NULL THEN p.dupr_id ELSE up.dupr_id END))=UPPER(?)
 UNION ALL SELECT 1 FROM tournament_registrations tr JOIN user_profiles up ON up.user_id=tr.user_id
 WHERE tr.tournament_id=? AND tr.status NOT IN ('cancelled','rejected') AND UPPER(TRIM(up.dupr_id))=UPPER(?) LIMIT 1`;
