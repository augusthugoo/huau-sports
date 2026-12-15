/** Compare stable person identities, never display names or their ordering. */
export function pairIdentityKey(ids: Iterable<string>): string | null {
  const unique = [...new Set(ids)].filter(Boolean).sort();
  return unique.length === 2 ? JSON.stringify(unique) : null;
}

export function blocksLegacyPair(ids: readonly string[], canonicalPeople: ReadonlySet<string>): boolean {
  return pairIdentityKey(ids) === null || ids.some(id => canonicalPeople.has(id));
}

export function redundantLegacyPairIds(entries: Iterable<{id: string; sourceKind?: string | undefined; identities: Iterable<string>}>): string[] {
  const rows = [...entries];
  const canonical = new Set<string>();
  for (const entry of rows) {
    if (!entry.sourceKind || entry.sourceKind === "legacy_pair") continue;
    const key = pairIdentityKey(entry.identities);
    if (key) canonical.add(key);
  }
  return rows.filter(entry => {
    if (entry.sourceKind !== "legacy_pair") return false;
    const key = pairIdentityKey(entry.identities);
    return key !== null && canonical.has(key);
  }).map(entry => entry.id);
}

/** Never remove a legacy entry with any known live dependency or locked structure. */
export const LEGACY_PAIR_UNREFERENCED_SQL = `NOT EXISTS (SELECT 1 FROM tournament_registrations r WHERE r.entry_id = tournament_entries.id)
AND NOT EXISTS (SELECT 1 FROM competition_group_entries g WHERE g.entry_id = tournament_entries.id)
AND NOT EXISTS (SELECT 1 FROM competition_encounters ce WHERE ce.entry_a_id = tournament_entries.id OR ce.entry_b_id = tournament_entries.id OR ce.winner_entry_id = tournament_entries.id)
AND NOT EXISTS (SELECT 1 FROM entry_invitations i WHERE i.entry_id = tournament_entries.id)
AND NOT EXISTS (SELECT 1 FROM registration_match_invitations i WHERE i.team_entry_id = tournament_entries.id)
AND NOT EXISTS (SELECT 1 FROM team_encounter_lineups l WHERE l.entry_id = tournament_entries.id)
AND EXISTS (SELECT 1 FROM tournament_categories c JOIN tournaments t ON t.id = c.tournament_id WHERE c.id = tournament_entries.category_id AND c.structure_locked = 0 AND t.structure_locked = 0)
AND NOT EXISTS (SELECT 1 FROM tournament_draw_sessions d WHERE d.category_id = tournament_entries.category_id)`;
