/** An administrative override is limited to maxima, never identity or invalid ratings. */
export function administrativeDuprOverrideAllowed(code: string | null, reason: string): boolean {
  return (code === "DUPR_LIMIT_EXCEEDED" || code === "CATEGORY_DUPR_LIMIT_EXCEEDED") && reason.trim().length >= 3 && reason.trim().length <= 500;
}

// Caller scopes the item query to one tournament/profile/category. These predicates
// intentionally refuse any attempted, discounted, paid or inconsistent manual order.
export const UNSAFE_MANUAL_ORDER_SQL = `(
  po.status NOT IN ('draft','awaiting_payment') OR po.payer_kind<>'manual_profile'
  OR po.amount_paid_minor<>0 OR po.amount_refunded_minor<>0 OR po.discount_minor<>0
  OR po.selected_method IS NOT NULL OR po.subtotal_minor<>po.total_amount_minor
  OR po.total_amount_minor<>(SELECT COALESCE(SUM(x.amount_minor),0) FROM payment_order_items x WHERE x.order_id=po.id)
  OR EXISTS (SELECT 1 FROM payment_attempts a WHERE a.order_id=po.id)
  OR EXISTS (SELECT 1 FROM payment_refunds f WHERE f.order_id=po.id)
)`;

export const LEGACY_SINGLE_SAFE_SQL = `
  e.source_kind='legacy_player' AND e.entry_type='individual' AND e.status='confirmed'
  AND (SELECT COUNT(*) FROM entry_members m WHERE m.entry_id=e.id)=1
  AND NOT EXISTS (SELECT 1 FROM tournament_registrations r WHERE r.entry_id=e.id)
  AND NOT EXISTS (SELECT 1 FROM competition_group_entries g WHERE g.entry_id=e.id)
  AND NOT EXISTS (SELECT 1 FROM competition_encounters x WHERE x.entry_a_id=e.id OR x.entry_b_id=e.id OR x.winner_entry_id=e.id)
  AND NOT EXISTS (SELECT 1 FROM entry_invitations i WHERE i.entry_id=e.id)
  AND NOT EXISTS (SELECT 1 FROM registration_match_invitations i WHERE i.team_entry_id=e.id)
  AND NOT EXISTS (SELECT 1 FROM team_encounter_lineups l WHERE l.entry_id=e.id)
`;
