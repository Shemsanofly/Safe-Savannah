// Guest requests: night escorts at a lodge, and activity check-ins ("I'm going on a walking safari until 17:00").
// Activity check-ins tell the risk engine who is really out on a trail right now.
import { z } from 'zod';
import type { Queryable } from '../db/pool.js';
import { DomainError } from './events.js';

// ============================================================ escorts
export const ESCORT_DESTINATIONS = ['dining', 'reception', 'bar', 'room', 'other'] as const;
export const ESCORT_LABEL: Record<(typeof ESCORT_DESTINATIONS)[number], string> = {
  dining: 'Restaurant', reception: 'Reception', bar: 'Bar / fire pit', room: 'Their tent or room', other: 'Other',
};

export const EscortInputSchema = z
  .object({
    from_place: z.string().trim().min(1, 'Say where you are, for example "Tent 7"').max(60),
    to_key: z.enum(ESCORT_DESTINATIONS),
    to_text: z.string().trim().max(60).optional().nullable(),
    people: z.coerce.number().int().min(1).max(60).default(1),
    note: z.string().trim().max(200).optional().nullable(),
  })
  .refine((e) => e.to_key !== 'other' || !!e.to_text, { message: 'Say where you want to go', path: ['to_text'] });

export interface EscortRow {
  id: number; tourist_id: number | null; tour_group_id?: number | null; lodge_id: string; from_place: string; to_key: string; to_text: string | null; people: number; note: string | null;
  status: 'requested' | 'accepted' | 'done' | 'cancelled'; escort_name: string | null; accepted_at: Date | null; done_at: Date | null; created_at: Date;
}
/**
 * Escorts are the visit_records rows with record_type 'escort'. closed_at is when the escort was done;
 * where from, where to and who walks with the guest are in details.
 */
const escortCols = (e = '') => `${e}id, ${e}tourist_id, ${e}lodge_id, ${e}details->>'from_place' AS from_place, ${e}details->>'to_key' AS to_key,
  ${e}details->>'to_text' AS to_text, (${e}details->>'people')::int AS people, ${e}details->>'note' AS note, ${e}status, ${e}details->>'escort_name' AS escort_name,
  (${e}details->>'accepted_at')::timestamptz AS accepted_at, ${e}closed_at AS done_at, ${e}created_at`;
const ESCORT_COLS = escortCols();
const num = <T extends { id: number }>(r: T): T => ({ ...r, id: Number(r.id) });

export async function requestEscort(
  db: Queryable, t: { id: number; lodge_id: string | null }, input: z.infer<typeof EscortInputSchema>,
): Promise<EscortRow> {
  if (!t.lodge_id) throw new DomainError(409, 'no_lodge', 'Escorts are arranged by your lodge. Check in with the QR code at reception first.');
  try {
    const r = await db.query<EscortRow>(
      `INSERT INTO visit_records (record_type, tourist_id, lodge_id, status, details)
       VALUES ('escort',$1,$2,'requested',jsonb_strip_nulls(jsonb_build_object('from_place',$3::text,'to_key',$4::text,'to_text',$5::text,'people',$6::int,'note',$7::text)))
       RETURNING ${ESCORT_COLS}`,
      [t.id, t.lodge_id, input.from_place, input.to_key, input.to_key === 'other' ? input.to_text : null, input.people, input.note || null],
    );
    return num(r.rows[0]!);
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new DomainError(409, 'escort_open', 'You already have an escort request. Cancel it to make a new one.');
    throw err;
  }
}

export async function cancelEscort(db: Queryable, touristId: number, id: number): Promise<void> {
  const r = await db.query(`UPDATE visit_records SET status = 'cancelled', details = details || jsonb_build_object('cancelled_at', now()) WHERE record_type = 'escort' AND id = $1 AND tourist_id = $2 AND status IN ('requested','accepted')`, [id, touristId]);
  if (!r.rowCount) throw new DomainError(404, 'not_found', 'This request is no longer open.');
}

/** The traveller's open request, or one finished in the last hour. */
export async function touristEscort(db: Queryable, touristId: number): Promise<EscortRow | null> {
  const r = await db.query<EscortRow>(
    `SELECT ${ESCORT_COLS} FROM visit_records WHERE record_type = 'escort' AND tourist_id = $1
        AND (status IN ('requested','accepted') OR (status = 'done' AND closed_at > now() - interval '1 hour'))
      ORDER BY created_at DESC LIMIT 1`,
    [touristId],
  );
  return r.rows[0] ? num(r.rows[0]) : null;
}

export async function lodgeEscorts(db: Queryable, lodgeId: string) {
  return (
    await db.query<EscortRow & { name: string; phone: string }>(
      `SELECT ${escortCols('e.')}, t.name, t.phone
         FROM visit_records e JOIN tourists t ON t.id = e.tourist_id
        WHERE e.record_type = 'escort' AND e.lodge_id = $1 AND (e.status IN ('requested','accepted') OR e.closed_at > now() - interval '3 hours')
        ORDER BY e.status = 'requested' DESC, e.status = 'accepted' DESC, e.created_at DESC LIMIT 20`,
      [lodgeId],
    )
  ).rows.map(num);
}

export async function acceptEscort(db: Queryable, lodgeId: string, id: number, op: { id: string; name: string }, escortName?: string | null): Promise<void> {
  const r = await db.query(
    `UPDATE visit_records SET status = 'accepted', details = details || jsonb_build_object('escort_name', $4::text, 'accepted_by', $3::text,
          'accepted_at', COALESCE(details->'accepted_at', to_jsonb(now())))
      WHERE record_type = 'escort' AND id = $1 AND lodge_id = $2 AND status IN ('requested','accepted')`,
    [id, lodgeId, op.id, escortName?.trim() || op.name],
  );
  if (!r.rowCount) throw new DomainError(404, 'not_found', 'This request is no longer open.');
}

export async function finishEscort(db: Queryable, lodgeId: string, id: number): Promise<void> {
  const r = await db.query(`UPDATE visit_records SET status = 'done', closed_at = now() WHERE record_type = 'escort' AND id = $1 AND lodge_id = $2 AND status IN ('requested','accepted')`, [id, lodgeId]);
  if (!r.rowCount) throw new DomainError(404, 'not_found', 'This request is no longer open.');
}

// ============================================================ activities
export const ACTIVITY_KINDS = ['game_drive', 'walking_safari', 'picnic', 'sundowner', 'other'] as const;
export const ACTIVITY_LABEL: Record<(typeof ACTIVITY_KINDS)[number], string> = {
  game_drive: 'game drive', walking_safari: 'walking safari', picnic: 'picnic', sundowner: 'sundowner', other: 'activity',
};
/** Overdue this long after the expected return time. */
export const OVERDUE_MINUTES = 30;
/** Places guests can go out to (properties themselves are not "out"). */
const OUTING_KINDS = ['trail', 'road', 'picnic', 'viewpoint', 'water', 'gate', 'other'];

export const ActivityInputSchema = z.object({
  kind: z.enum(ACTIVITY_KINDS),
  zone_id: z.coerce.number().int().positive(),
  people: z.coerce.number().int().min(1).max(60).optional(),
  starts_at: z.string().datetime({ offset: true }).optional(),
  ends_at: z.string().datetime({ offset: true }),
});

export interface ActivityRow {
  id: number; tourist_id: number | null; tour_group_id?: number | null; lodge_id: string | null; area_id: string; zone_id: number; kind: string; people: number;
  starts_at: Date; ends_at: Date; returned_at: Date | null; cancelled_at: Date | null; created_by: string; created_at: Date;
  zone_name?: string; status?: string;
}

export function activityStatus(a: Pick<ActivityRow, 'starts_at' | 'ends_at' | 'returned_at' | 'cancelled_at'>, now = Date.now()): 'cancelled' | 'returned' | 'planned' | 'out' | 'overdue' {
  if (a.cancelled_at) return 'cancelled';
  if (a.returned_at) return 'returned';
  if (new Date(a.starts_at).getTime() > now) return 'planned';
  return now > new Date(a.ends_at).getTime() + OVERDUE_MINUTES * 60_000 ? 'overdue' : 'out';
}
/**
 * Activities are the visit_records rows with record_type 'activity'. closed_at is when the guests came
 * back; the kind of activity, the number of people and a cancellation are in details.
 */
const activityCols = (a = '') => `${a}id, ${a}tourist_id, ${a}lodge_id, ${a}area_id, ${a}zone_id, ${a}details->>'kind' AS kind, (${a}details->>'people')::int AS people,
  ${a}starts_at, ${a}ends_at, ${a}closed_at AS returned_at, (${a}details->>'cancelled_at')::timestamptz AS cancelled_at, ${a}details->>'created_by' AS created_by,
  ${a}created_at, ${a}tour_group_id`;
const ACTIVITY_COLS = activityCols();
const ACTIVITY_COLS_A = activityCols('a.');
const withStatus = <T extends ActivityRow>(a: T) => ({ ...a, id: Number(a.id), zone_id: Number(a.zone_id), status: activityStatus(a) });

export async function activityPlaces(db: Queryable, areaId: string) {
  return (
    await db.query<{ id: number; name: string; kind: string }>(
      `SELECT id, name, kind FROM safety_zones WHERE area_id = $1 AND active AND kind = ANY($2::text[]) ORDER BY name`,
      [areaId, OUTING_KINDS],
    )
  ).rows.map((z) => ({ ...z, id: Number(z.id) }));
}

export async function startActivity(
  db: Queryable,
  args: { touristId: number; lodgeId: string | null; areaId: string; groupSize: number; createdBy: string; input: z.infer<typeof ActivityInputSchema> },
): Promise<ActivityRow> {
  const { input } = args;
  const zone = (await db.query<{ area_id: string; kind: string }>('SELECT area_id, kind FROM safety_zones WHERE id = $1 AND active', [input.zone_id])).rows[0];
  if (!zone || zone.area_id !== args.areaId || !OUTING_KINDS.includes(zone.kind)) throw new DomainError(400, 'unknown_place', 'Choose a place in your area');
  const starts = input.starts_at ? new Date(input.starts_at) : new Date();
  const ends = new Date(input.ends_at);
  if (ends.getTime() <= starts.getTime()) throw new DomainError(400, 'invalid_time', 'The return time must be after the start');
  if (ends.getTime() - starts.getTime() > 24 * 3_600_000) throw new DomainError(400, 'invalid_time', 'An activity can last at most 24 hours');
  if (starts.getTime() < Date.now() - 3_600_000 || starts.getTime() > Date.now() + 7 * 86_400_000) throw new DomainError(400, 'invalid_time', 'Choose a start time from now up to a week ahead');
  const live = await db.query(`SELECT 1 FROM visit_records WHERE record_type = 'activity' AND tourist_id = $1 AND closed_at IS NULL AND details->>'cancelled_at' IS NULL AND ends_at > now() - interval '12 hours'`, [args.touristId]);
  if (live.rowCount) throw new DomainError(409, 'activity_open', 'You already have an activity checked in. Mark it as back first.');
  const r = await db.query<ActivityRow>(
    `INSERT INTO visit_records (record_type, tourist_id, lodge_id, area_id, zone_id, starts_at, ends_at, details)
     VALUES ('activity',$1,$2,$3,$4,$7,$8,jsonb_build_object('kind',$5::text,'people',$6::int,'created_by',$9::text)) RETURNING ${ACTIVITY_COLS}`,
    [args.touristId, args.lodgeId, args.areaId, input.zone_id, input.kind, input.people ?? args.groupSize, starts, ends, args.createdBy],
  );
  return withStatus(r.rows[0]!);
}

/** Mark back (or cancel a planned one). Scope: the guest themselves, or the guest's lodge. */
export async function endActivity(db: Queryable, id: number, scope: { touristId?: number; lodgeId?: string }, how: 'returned' | 'cancelled' = 'returned'): Promise<void> {
  const r = await db.query(
    `UPDATE visit_records SET ${how === 'returned' ? 'closed_at = now()' : "details = details || jsonb_build_object('cancelled_at', now())"}
      WHERE record_type = 'activity' AND id = $1 AND closed_at IS NULL AND details->>'cancelled_at' IS NULL
        AND ($2::bigint IS NULL OR tourist_id = $2) AND ($3::text IS NULL OR lodge_id = $3)`,
    [id, scope.touristId ?? null, scope.lodgeId ?? null],
  );
  if (!r.rowCount) throw new DomainError(404, 'not_found', 'This activity is no longer open.');
}

/** Groups out in an area now (started, not back, at most 3 hours past their return time). Used by the risk engine and the map. */
export async function liveActivities(db: Queryable, areaId: string | null) {
  return (
    await db.query<ActivityRow & { zone_name: string; tourist_name: string | null; lodge_name: string | null; tour_operator_name: string | null }>(
      `SELECT ${ACTIVITY_COLS_A}, z.name AS zone_name, t.name AS tourist_name, l.name AS lodge_name, o.name AS tour_operator_name
         FROM visit_records a JOIN safety_zones z ON z.id = a.zone_id LEFT JOIN tourists t ON t.id = a.tourist_id LEFT JOIN lodges l ON l.id = a.lodge_id
         LEFT JOIN visit_records g ON g.record_type = 'tour_group' AND g.id = a.tour_group_id LEFT JOIN visit_records o ON o.record_type = 'tour_operator' AND o.code = g.tour_operator_id
        WHERE a.record_type = 'activity' AND ($1::text IS NULL OR a.area_id = $1) AND a.closed_at IS NULL AND a.details->>'cancelled_at' IS NULL
          AND a.starts_at <= now() AND a.ends_at > now() - interval '3 hours'
        ORDER BY a.ends_at`,
      [areaId],
    )
  ).rows.map(withStatus);
}

export async function touristActivity(db: Queryable, touristId: number) {
  const r = await db.query<ActivityRow & { zone_name: string }>(
    `SELECT ${ACTIVITY_COLS_A}, z.name AS zone_name FROM visit_records a JOIN safety_zones z ON z.id = a.zone_id
      WHERE a.record_type = 'activity' AND a.tourist_id = $1 AND a.details->>'cancelled_at' IS NULL AND (a.closed_at IS NULL OR a.closed_at > now() - interval '1 hour')
      ORDER BY a.created_at DESC LIMIT 1`,
    [touristId],
  );
  return r.rows[0] ? withStatus(r.rows[0]) : null;
}

export async function lodgeActivities(db: Queryable, lodgeId: string) {
  return (
    await db.query<ActivityRow & { zone_name: string; name: string; phone: string }>(
      `SELECT ${ACTIVITY_COLS_A}, z.name AS zone_name, t.name, t.phone
         FROM visit_records a JOIN safety_zones z ON z.id = a.zone_id JOIN tourists t ON t.id = a.tourist_id
        WHERE a.record_type = 'activity' AND a.lodge_id = $1 AND a.details->>'cancelled_at' IS NULL
          AND ((a.closed_at IS NULL AND a.ends_at > now() - interval '12 hours') OR a.closed_at > now() - interval '3 hours')
        ORDER BY a.closed_at IS NOT NULL, a.ends_at`,
      [lodgeId],
    )
  ).rows.map(withStatus);
}
