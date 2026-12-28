import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createPool, type Db } from '../src/db/pool.js';
import { dbAvailable, TEST_DATABASE_URL } from './helpers/db.js';

/**
 * Migration 013 folds 25 tables into system_records, gate_records, visit_records and cameras.zone_status.
 * Migration 014 then slims those three tables: keys, links and the fields shared by several kinds of
 * record stay as columns, and what only one kind of record uses moves into a "details" JSON column.
 * This builds the database as it was before (migrations 001-012), puts rows in every one of those 25
 * tables, applies 013 and 014 and checks that each row arrived with its values and its links.
 */
const available = await dbAvailable();
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');

const AREA = 'serengeti-seronera';
const VERSION = '11111111-1111-4111-8111-111111111111';
const SESSION = '33333333-3333-4333-8333-333333333333';
const COMMAND = '55555555-5555-4555-8555-555555555555';
const at = (minute: number) => `2026-03-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v);

describe.skipIf(!available)('migrations 013 and 014: 25 tables merged into 12 slim ones without losing data (PostgreSQL)', () => {
  let db: Db;
  let applied: string[] = [];
  const zone = { trail: 0, road: 0 };
  const tourist = { one: 0, two: 0, three: 0 };
  const event = { lion: 0, sos: 0 };
  let job = 0;

  const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
  const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await rows<T>(sql, params))[0]!;
  const id = async (sql: string, params: unknown[] = []) => Number((await one<{ id: number }>(sql, params)).id);

  beforeAll(async () => {
    if (!/test/i.test(TEST_DATABASE_URL)) throw new Error('Refusing to reset a database whose URL does not contain "test"');
    db = createPool(TEST_DATABASE_URL, 5);
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');

    // The database as it stood before the merge.
    await db.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const before = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql') && f < '013').sort();
    expect(before).toHaveLength(12);
    for (const [i, file] of before.entries()) {
      await db.query(await readFile(path.join(migrationsDir, file), 'utf8'));
      await db.query('INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)', [file, at(i)]);
    }

    // Records the merged tables hang off. None of these tables is touched by the merge.
    await db.query("INSERT INTO areas (id, name, region, center_lat, center_lng) VALUES ($1, 'Serengeti NP — Seronera', 'Mara', -2.45, 34.82)", [AREA]);
    const geometry = JSON.stringify([[-2.45, 34.82], [-2.45, 34.83], [-2.46, 34.83], [-2.46, 34.82]]);
    const newZone = (name: string, kind: string) =>
      id("INSERT INTO safety_zones (area_id, name, kind, sensitivity, occupancy, geometry) VALUES ($1, $2, $3, 'medium', 'daytime', $4) RETURNING id", [AREA, name, kind, geometry]);
    zone.trail = await newZone('Walking trail', 'trail');
    zone.road = await newZone('Main road', 'road');
    await db.query("INSERT INTO lodges (id, name, area_id, zone_id, checkin_code) VALUES ('camp-a', 'Camp A', $1, $2, 'CAMPA123')", [AREA, zone.road]);
    const newTourist = (name: string, phone: string) =>
      id("INSERT INTO tourists (name, phone, pin_hash, area_id, trip_start, trip_end, lodge_id) VALUES ($1, $2, 'x', $3, '2026-02-25', '2026-03-10', 'camp-a') RETURNING id", [name, phone, AREA]);
    tourist.one = await newTourist('Ana', '+255765000301');
    tourist.two = await newTourist('Ben', '+255765000302');
    tourist.three = await newTourist('Chi', '+255765000303');
    await db.query(
      `INSERT INTO tour_operators (id, name, phone, active, demo, created_at) VALUES
         ('kilima', 'Kilima Safaris', '+255754000400', true, true, $1), ('idle-co', 'Idle & Co', NULL, false, false, $2)`,
      [at(1), at(2)],
    );
    await db.query(
      `INSERT INTO operators (id, name, pin_hash, role, lodge_id, tour_operator_id) VALUES
         ('admin', 'Admin', 'x', 'admin', NULL, NULL), ('neema', 'Neema', 'x', 'ranger', NULL, NULL),
         ('desk1', 'Front desk', 'x', 'host', 'camp-a', NULL), ('guide1', 'Guide', 'x', 'guide', NULL, 'kilima')`,
    );
    await db.query("INSERT INTO cameras (id, label) VALUES ('cam-1', 'Gate camera'), ('cam-2', 'Spare camera')");
    const newEvent = (kind: string, source: string, title: string) =>
      id('INSERT INTO events (kind, source, title, area_id, first_seen_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $5) RETURNING id', [kind, source, title, AREA, at(3)]);
    event.lion = await newEvent('wildlife', 'simulated', 'Lion near Camp A');
    event.sos = await newEvent('sos', 'report', 'Guest needs help');
    // The outbox finds a roll call's reminders by this kind, so roll calls must keep their ids.
    job = await id("INSERT INTO notification_jobs (event_id, recipient_alias, kind) VALUES ($1, 'tourist-1', 'rollcall-7') RETURNING id", [event.lion]);

    // --- the ten system tables and zone_status
    await db.query(`INSERT INTO app_flags (key, value, updated_at) VALUES ('simulator_paused', 'true', $1), ('demo_banner', '{"on": false}', $2)`, [at(4), at(5)]);
    await db.query(
      `INSERT INTO event_actions (id, event_id, actor, action, channel, note, client_action_id, created_at) VALUES
         (5, $1, 'admin', 'acknowledged', 'dashboard', NULL, 'ca-1', $2), (11, $1, 'neema', 'note', NULL, 'On the way', NULL, $3)`,
      [event.lion, at(6), at(7)],
    );
    await db.query(
      `INSERT INTO notification_attempts (job_id, started_at, finished_at, outcome, http_status, detail) VALUES
         ($1, $2, $3, 'transient', 503, 'gateway timeout'), ($1, $4, $5, 'accepted', 201, NULL)`,
      [job, at(8), at(9), at(10), at(11)],
    );
    await db.query("INSERT INTO mock_sms_messages (recipient_alias, to_number, body, created_at) VALUES ('duty', '+255700000001', 'Lion near Camp A', $1)", [at(12)]);
    await db.query("INSERT INTO simulated_calls (job_id, to_number, script, created_at) VALUES ($1, '+255700000002', 'Press 1 to acknowledge', $2)", [job, at(13)]);
    await db.query("INSERT INTO channel_log (channel, session_id, phone, input, response, simulated, created_at) VALUES ('ussd', 's-1', '+255754000101', '1*2', 'END Acknowledged', true, $1)", [at(14)]);
    await db.query("INSERT INTO gate_permission_audit (staff_id, zone_id, active, expires_at, actor_id, created_at) VALUES ('guide1', $1, true, $2, 'admin', $3)", [zone.trail, at(59), at(15)]);
    await db.query(
      "INSERT INTO staff_face_audit (staff_id, actor_id, action, enrollment_kind, created_at) VALUES ('guide1', 'admin', 'enrolled', 'live', $1), ('neema', 'admin', 'erased', NULL, $2)",
      [at(16), at(17)],
    );
    await db.query("INSERT INTO gate_station_audit (zone_id, actor_id, created_at) VALUES ($1, 'admin', $2)", [zone.trail, at(18)]);
    await db.query(
      `INSERT INTO zone_status (camera_id, zone_id, zone_label, state, in_zone, streak, clear_ms, updated_at) VALUES
         ('cam-1', 'path-a', 'Guest path A', 'alerting', true, 3, 0, $1), ('cam-1', 'car-park', 'Car park', 'armed', false, 0, 1500, $1)`,
      [at(19)],
    );

    // --- the six gate tables
    await db.query(
      `INSERT INTO staff_gate_permissions (staff_id, zone_id, active, expires_at, updated_by, updated_at) VALUES
         ('guide1', $1, true, $3, 'admin', $4), ('neema', $2, false, NULL, 'admin', $5)`,
      [zone.trail, zone.road, at(59), at(20), at(21)],
    );
    await db.query(
      "INSERT INTO staff_face_profiles (staff_id, version, model_id, encrypted_template, active, consent_at, enrolled_by, updated_at, enrollment_kind) VALUES ('guide1', $1, 'model-x', 'c2VjcmV0', true, $2, 'admin', $3, 'live')",
      [VERSION, at(22), at(23)],
    );
    await db.query(
      `INSERT INTO gate_access_attempts (id, zone_id, claimed_staff_id, staff_id, checked_by, decision, reason, identity_confirmed, method, tourist_count, face_similarity, created_at, reviewed_by, reviewed_at, review_note) VALUES
         (3, $1, 'guide1', 'guide1', 'neema', 'allowed', 'face_authorized', true, 'face', 4, 0.75, $2, NULL, NULL, NULL),
         (8, $1, 'ghost', NULL, 'neema', 'denied', 'invalid_credentials', false, 'credentials', 0, NULL, $3, 'admin', $4, 'Mistyped PIN')`,
      [zone.trail, at(24), at(25), at(26)],
    );
    await db.query(
      `INSERT INTO face_gate_challenges (id, actor_id, zone_id, tourist_count, direction, phase, staff_id, profile_version, base_yaw, last_frame_at, frame_hashes, frames, minimum_similarity, created_at, expires_at)
       VALUES ($1, 'neema', $2, 4, -1, 'complete', 'guide1', $3, 0.5, $4, '["h1", "h2"]', 2, 0.75, $4, $5)`,
      [SESSION, zone.trail, VERSION, at(27), at(28)],
    );
    await db.query(
      `INSERT INTO gate_open_commands (id, challenge_id, attempt_id, zone_id, staff_id, profile_version, actor_id, tourist_count, mode, status, created_at, not_after, accepted_at, opened_at, closed_at, close_after)
       VALUES ($1, $2, 3, $3, 'guide1', $4, 'neema', 4, 'simulated', 'closed', $5, $6, $5, $5, $7, $7)`,
      [COMMAND, SESSION, zone.trail, VERSION, at(29), at(30), at(31)],
    );
    await db.query("INSERT INTO gate_controller_state (zone_id, state, safety_ready, observed_at, updated_at) VALUES ($1, 'closed', true, $2, $3)", [zone.trail, at(32), at(33)]);

    // --- the eight guest and tour tables
    await db.query(
      `INSERT INTO tourist_alerts (area_id, tourist_id, event_id, level, title_en, title_sw, body_en, body_sw, actions_en, actions_sw, place, created_at, expires_at, demo, content) VALUES
         ($1, $2, $3, 'danger', 'Lion nearby', 'Simba karibu', 'Stay inside', 'Kaa ndani', '["Stay in your tent"]', '["Kaa hemani"]', 'Camp A', $4, $5, false, '{"fr": {"title": "Lion"}}'),
         ($1, NULL, NULL, 'info', 'Road closed', 'Barabara imefungwa', 'Use the north gate', 'Tumia lango la kaskazini', '[]', '[]', NULL, $6, NULL, true, NULL)`,
      [AREA, tourist.one, event.lion, at(34), at(58), at(35)],
    );
    await db.query(
      `INSERT INTO guest_checks (id, lodge_id, event_id, reason, started_by, started_at, completed_at, closed_at, closed_reason, demo, reason_i18n) VALUES
         (7, 'camp-a', $1, 'Lion near Camp A', 'system', $2, NULL, $3, 'all_clear', false, '{"sw": "Simba karibu na kambi"}'),
         (9, 'camp-a', NULL, 'Safety check at Camp A', 'desk1', $4, NULL, NULL, NULL, false, NULL)`,
      [event.lion, at(36), at(37), at(38)],
    );
    await db.query(
      `INSERT INTO guest_check_responses (check_id, tourist_id, status, channel, responded_at, marked_by, sos_event_id) VALUES
         (7, $1, 'safe', 'app', $4, NULL, NULL), (7, $2, 'help', 'sms', $5, NULL, $6),
         (9, $1, 'pending', NULL, NULL, NULL, NULL), (9, $3, 'safe', 'host', $7, 'desk1', NULL)`,
      [tourist.one, tourist.two, tourist.three, at(39), at(40), event.sos, at(41)],
    );
    await db.query(
      `INSERT INTO escort_requests (tourist_id, lodge_id, from_place, to_key, to_text, people, note, status, escort_name, accepted_by, accepted_at, done_at, cancelled_at, created_at) VALUES
         ($1, 'camp-a', 'Tent 1', 'dining', NULL, 2, 'After dark', 'done', 'Baraka', 'desk1', $3, $4, NULL, $5),
         ($2, 'camp-a', 'Tent 2', 'other', 'Car park', 1, NULL, 'requested', NULL, NULL, NULL, NULL, NULL, $6)`,
      [tourist.one, tourist.two, at(43), at(44), at(42), at(45)],
    );
    await db.query(
      `INSERT INTO tour_groups (id, tour_operator_id, name, guide_id, area_id, zone_id, kind, day, ends_at, status, entered_at, entry_zone_id, entry_method, entry_attempt_id, declared_count, returned_at, created_by, created_at, demo) VALUES
         (2, 'kilima', 'Morning drive', 'guide1', $1, $2, 'game_drive', '2026-03-01', $4, 'back', $5, $2, 'manual', NULL, 5, $6, 'guide1', $7, false),
         (5, 'kilima', 'Walking safari', 'guide1', $1, $3, 'walking_safari', '2026-03-01', $8, 'in_park', $9, $3, 'face', 3, 4, NULL, 'guide1', $10, true)`,
      [AREA, zone.road, zone.trail, at(50), at(47), at(49), at(46), at(57), at(51), at(48)],
    );
    await db.query(
      'INSERT INTO tour_group_members (group_id, tourist_id, added_at, left_at) VALUES (2, $1, $4, $5), (5, $2, $6, NULL), (5, $3, $6, NULL)',
      [tourist.one, tourist.two, tourist.three, at(46), at(49), at(48)],
    );
    await db.query(
      `INSERT INTO guest_activities (tourist_id, lodge_id, area_id, zone_id, kind, people, starts_at, ends_at, returned_at, cancelled_at, created_by, created_at, tour_group_id) VALUES
         ($1, 'camp-a', $2, $3, 'game_drive', 2, $5, $6, $7, NULL, 'tourist', $5, NULL),
         (NULL, NULL, $2, $4, 'walking_safari', 4, $8, $9, NULL, NULL, 'guide1', $8, 5)`,
      [tourist.one, AREA, zone.road, zone.trail, at(52), at(54), at(53), at(51), at(57)],
    );

    expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).n).toBe(34);
    applied = await migrate(db);
  });

  afterAll(async () => {
    await db?.end();
  });

  it('applies only the merge and the slimming, and leaves exactly 12 tables', async () => {
    expect(applied).toEqual(['013_merge_to_12_tables.sql', '014_slim_merged_tables.sql']);
    const tables = await rows<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1");
    expect(tables.map((t) => t.table_name)).toEqual([
      'areas', 'cameras', 'detections', 'events', 'gate_records', 'lodges', 'notification_jobs', 'operators', 'safety_zones', 'system_records', 'tourists', 'visit_records',
    ]);
    expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.views WHERE table_schema = 'public'")).n).toBe(0);
    expect(await migrate(db)).toEqual([]);
  });

  it('keeps only keys, links and shared fields as columns of the three merged tables', async () => {
    const columns = async (table: string) =>
      (await rows<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [table]))
        .map((c) => c.column_name).sort();
    expect(await columns('system_records')).toEqual([
      'action', 'actor', 'actor_id', 'created_at', 'details', 'event_id', 'id', 'job_id', 'key', 'note', 'record_type', 'staff_id', 'updated_at', 'zone_id',
    ]);
    expect(await columns('gate_records')).toEqual([
      'active', 'actor_id', 'attempt_id', 'created_at', 'details', 'expires_at', 'id', 'record_type', 'reviewed_by', 'staff_id', 'status', 'tourist_count', 'uid', 'updated_at',
      'zone_id',
    ]);
    expect(await columns('visit_records')).toEqual([
      'area_id', 'check_id', 'closed_at', 'code', 'created_at', 'details', 'ends_at', 'entry_attempt_id', 'entry_zone_id', 'event_id', 'group_id', 'guide_id', 'id', 'lodge_id',
      'name', 'record_type', 'sos_event_id', 'starts_at', 'status', 'tour_group_id', 'tour_operator_id', 'tourist_id', 'zone_id',
    ]);
    // Every link between tables is still there.
    const links = await one<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.table_constraints WHERE table_schema = 'public' AND constraint_type = 'FOREIGN KEY'");
    expect(links.n).toBe(42);
  });

  it('moves the migration history and the settings', async () => {
    const history = await rows<{ key: string; created_at: Date }>("SELECT key, created_at FROM system_records WHERE record_type = 'migration' ORDER BY key");
    expect(history).toHaveLength(14);
    expect(history[0]!.key).toBe('001_init.sql');
    expect(iso(history[0]!.created_at)).toBe(at(0));
    expect(history[12]!.key).toBe('013_merge_to_12_tables.sql');
    expect(history[13]!.key).toBe('014_slim_merged_tables.sql');

    const settings = await rows("SELECT key, details->'value' AS value, updated_at FROM system_records WHERE record_type = 'setting' ORDER BY key");
    expect(settings.map((s) => [s.key, s.value, iso(s.updated_at)])).toEqual([
      ['demo_banner', { on: false }, at(5)],
      ['simulator_paused', true, at(4)],
    ]);
  });

  it('keeps incident actions under their ids, and the message and channel logs with their values', async () => {
    const actions = await rows("SELECT id, event_id, actor, action, details->>'channel' AS channel, note, details->>'client_action_id' AS client_action_id, created_at FROM system_records WHERE record_type = 'event_action' ORDER BY id");
    expect(actions.map((a) => ({ ...a, created_at: iso(a.created_at) }))).toEqual([
      { id: 5, event_id: event.lion, actor: 'admin', action: 'acknowledged', channel: 'dashboard', note: null, client_action_id: 'ca-1', created_at: at(6) },
      { id: 11, event_id: event.lion, actor: 'neema', action: 'note', channel: null, note: 'On the way', client_action_id: null, created_at: at(7) },
    ]);
    // New records are numbered after every record that was moved.
    const highest = (await one<{ id: number }>('SELECT max(id) AS id FROM system_records')).id;
    const next = await id("INSERT INTO system_records (record_type, event_id, actor, action) VALUES ('event_action', $1, 'admin', 'note') RETURNING id", [event.lion]);
    expect(next).toBeGreaterThan(highest);
    await db.query('DELETE FROM system_records WHERE id = $1', [next]);

    const attempts = await rows(`SELECT job_id, (details->>'started_at')::timestamptz AS started_at, created_at AS finished_at, details->>'outcome' AS outcome, (details->>'http_status')::int AS http_status, note AS detail
         FROM system_records WHERE record_type = 'send_attempt' ORDER BY id`);
    expect(attempts.map((a) => ({ ...a, started_at: iso(a.started_at), finished_at: iso(a.finished_at) }))).toEqual([
      { job_id: job, started_at: at(8), finished_at: at(9), outcome: 'transient', http_status: 503, detail: 'gateway timeout' },
      { job_id: job, started_at: at(10), finished_at: at(11), outcome: 'accepted', http_status: 201, detail: null },
    ]);

    const sms = await one("SELECT details->>'recipient_alias' AS recipient_alias, details->>'to_number' AS to_number, details->>'body' AS body, created_at FROM system_records WHERE record_type = 'mock_sms'");
    expect({ ...sms, created_at: iso(sms.created_at) }).toEqual({ recipient_alias: 'duty', to_number: '+255700000001', body: 'Lion near Camp A', created_at: at(12) });
    const call = await one("SELECT job_id, details->>'to_number' AS to_number, details->>'body' AS script, created_at FROM system_records WHERE record_type = 'simulated_call'");
    expect({ ...call, created_at: iso(call.created_at) }).toEqual({ job_id: job, to_number: '+255700000002', script: 'Press 1 to acknowledge', created_at: at(13) });
    const session = await one(`SELECT details->>'channel' AS channel, details->>'session_id' AS session_id, details->>'phone' AS phone, details->>'input' AS input, details->>'response' AS response,
              (details->>'simulated')::boolean AS simulated, created_at FROM system_records WHERE record_type = 'channel_session'`);
    expect({ ...session, created_at: iso(session.created_at) }).toEqual({
      channel: 'ussd', session_id: 's-1', phone: '+255754000101', input: '1*2', response: 'END Acknowledged', simulated: true, created_at: at(14),
    });
  });

  it('keeps the three gate audit trails', async () => {
    const permission = await one("SELECT staff_id, zone_id, (details->>'active')::boolean AS active, (details->>'expires_at')::timestamptz AS expires_at, actor_id, created_at FROM system_records WHERE record_type = 'gate_permission_audit'");
    expect({ ...permission, expires_at: iso(permission.expires_at), created_at: iso(permission.created_at) }).toEqual({
      staff_id: 'guide1', zone_id: zone.trail, active: true, expires_at: at(59), actor_id: 'admin', created_at: at(15),
    });
    const face = await rows("SELECT staff_id, actor_id, action, details->>'enrollment_kind' AS enrollment_kind, created_at FROM system_records WHERE record_type = 'face_audit' ORDER BY id");
    expect(face.map((f) => ({ ...f, created_at: iso(f.created_at) }))).toEqual([
      { staff_id: 'guide1', actor_id: 'admin', action: 'enrolled', enrollment_kind: 'live', created_at: at(16) },
      { staff_id: 'neema', actor_id: 'admin', action: 'erased', enrollment_kind: null, created_at: at(17) },
    ]);
    const station = await one("SELECT zone_id, actor_id, created_at FROM system_records WHERE record_type = 'gate_station_audit'");
    expect({ ...station, created_at: iso(station.created_at) }).toEqual({ zone_id: zone.trail, actor_id: 'admin', created_at: at(18) });
  });

  it('stores each camera\'s zone state on the camera', async () => {
    const cams = await rows<{ id: string; zone_status: Record<string, Record<string, unknown>> }>('SELECT id, zone_status FROM cameras ORDER BY id');
    expect(cams[1]).toEqual({ id: 'cam-2', zone_status: {} });
    const states = cams[0]!.zone_status;
    expect(Object.keys(states).sort()).toEqual(['car-park', 'path-a']);
    expect(states['path-a']).toMatchObject({ zone_label: 'Guest path A', state: 'alerting', in_zone: true, streak: 3, clear_ms: 0 });
    expect(states['car-park']).toMatchObject({ zone_label: 'Car park', state: 'armed', in_zone: false, streak: 0, clear_ms: 1500 });
    expect(new Date(String(states['path-a']!.updated_at)).toISOString()).toBe(at(19));
  });

  it('moves gate permissions, face profiles and controller state', async () => {
    const permissions = await rows("SELECT staff_id, zone_id, active, expires_at, actor_id AS updated_by, updated_at FROM gate_records WHERE record_type = 'permission' ORDER BY staff_id");
    expect(permissions.map((p) => ({ ...p, expires_at: iso(p.expires_at), updated_at: iso(p.updated_at) }))).toEqual([
      { staff_id: 'guide1', zone_id: zone.trail, active: true, expires_at: at(59), updated_by: 'admin', updated_at: at(20) },
      { staff_id: 'neema', zone_id: zone.road, active: false, expires_at: null, updated_by: 'admin', updated_at: at(21) },
    ]);
    const profile = await one(
      `SELECT staff_id, details->>'profile_version' AS version, details->>'model_id' AS model_id, details->>'encrypted_template' AS encrypted_template, active,
              (details->>'consent_at')::timestamptz AS consent_at, actor_id AS enrolled_by, updated_at, details->>'enrollment_kind' AS enrollment_kind
         FROM gate_records WHERE record_type = 'face_profile'`,
    );
    expect({ ...profile, consent_at: iso(profile.consent_at), updated_at: iso(profile.updated_at) }).toEqual({
      staff_id: 'guide1', version: VERSION, model_id: 'model-x', encrypted_template: 'c2VjcmV0', active: true, consent_at: at(22), enrolled_by: 'admin', updated_at: at(23), enrollment_kind: 'live',
    });
    const controller = await one("SELECT zone_id, status AS state, (details->>'safety_ready')::boolean AS safety_ready, (details->>'observed_at')::timestamptz AS observed_at, updated_at FROM gate_records WHERE record_type = 'controller_state'");
    expect({ ...controller, observed_at: iso(controller.observed_at), updated_at: iso(controller.updated_at) }).toEqual({
      zone_id: zone.trail, state: 'closed', safety_ready: true, observed_at: at(32), updated_at: at(33),
    });
  });

  it('keeps gate attempts under their ids, with the face session and the open command still linked', async () => {
    const attempts = await rows(
      `SELECT id, zone_id, details->>'claimed_staff_id' AS claimed_staff_id, staff_id, actor_id AS checked_by, status AS decision, details->>'reason' AS reason,
              (details->>'identity_confirmed')::boolean AS identity_confirmed, details->>'method' AS method, tourist_count, (details->>'face_similarity')::real AS face_similarity,
              created_at, reviewed_by, (details->>'reviewed_at')::timestamptz AS reviewed_at, details->>'review_note' AS review_note
         FROM gate_records WHERE record_type = 'attempt' ORDER BY id`,
    );
    expect(attempts.map((a) => ({ ...a, created_at: iso(a.created_at), reviewed_at: iso(a.reviewed_at) }))).toEqual([
      { id: 3, zone_id: zone.trail, claimed_staff_id: 'guide1', staff_id: 'guide1', checked_by: 'neema', decision: 'allowed', reason: 'face_authorized', identity_confirmed: true,
        method: 'face', tourist_count: 4, face_similarity: 0.75, created_at: at(24), reviewed_by: null, reviewed_at: null, review_note: null },
      { id: 8, zone_id: zone.trail, claimed_staff_id: 'ghost', staff_id: null, checked_by: 'neema', decision: 'denied', reason: 'invalid_credentials', identity_confirmed: false,
        method: 'credentials', tourist_count: 0, face_similarity: null, created_at: at(25), reviewed_by: 'admin', reviewed_at: at(26), review_note: 'Mistyped PIN' },
    ]);
    const others = await one<{ id: number }>("SELECT min(id) AS id FROM gate_records WHERE record_type <> 'attempt'");
    expect(others.id).toBeGreaterThan(8);

    const session = await one(
      `SELECT uid AS id, actor_id, zone_id, tourist_count, (details->>'direction')::int AS direction, status AS phase, staff_id, details->>'profile_version' AS profile_version,
              (details->>'base_yaw')::real AS base_yaw, (details->>'last_frame_at')::timestamptz AS last_frame_at, details->'frame_hashes' AS frame_hashes,
              (details->>'frames')::int AS frames, (details->>'minimum_similarity')::real AS minimum_similarity, (details->>'trusted_liveness_at')::timestamptz AS trusted_liveness_at,
              details->>'trusted_liveness_hash' AS trusted_liveness_hash, created_at, expires_at FROM gate_records WHERE record_type = 'face_session'`,
    );
    expect({ ...session, last_frame_at: iso(session.last_frame_at), created_at: iso(session.created_at), expires_at: iso(session.expires_at) }).toEqual({
      id: SESSION, actor_id: 'neema', zone_id: zone.trail, tourist_count: 4, direction: -1, phase: 'complete', staff_id: 'guide1', profile_version: VERSION, base_yaw: 0.5,
      last_frame_at: at(27), frame_hashes: ['h1', 'h2'], frames: 2, minimum_similarity: 0.75, trusted_liveness_at: null, trusted_liveness_hash: null, created_at: at(27), expires_at: at(28),
    });
    const command = await one(
      `SELECT uid AS id, details->>'challenge_id' AS challenge_id, attempt_id, zone_id, staff_id, details->>'profile_version' AS profile_version, actor_id, tourist_count,
              details->>'mode' AS mode, status, created_at, expires_at AS not_after, (details->>'accepted_at')::timestamptz AS accepted_at,
              (details->>'opened_at')::timestamptz AS opened_at, (details->>'closed_at')::timestamptz AS closed_at, (details->>'close_after')::timestamptz AS close_after,
              details->>'error_code' AS error_code FROM gate_records WHERE record_type = 'open_command'`,
    );
    expect(Object.fromEntries(Object.entries(command).map(([k, v]) => [k, iso(v)]))).toEqual({
      id: COMMAND, challenge_id: SESSION, attempt_id: 3, zone_id: zone.trail, staff_id: 'guide1', profile_version: VERSION, actor_id: 'neema', tourist_count: 4, mode: 'simulated',
      status: 'closed', created_at: at(29), not_after: at(30), accepted_at: at(29), opened_at: at(29), closed_at: at(31), close_after: at(31), error_code: null,
    });
  });

  it('keeps roll calls under their ids with every guest answer', async () => {
    const checks = await rows(
      `SELECT id, lodge_id, event_id, details->>'reason' AS reason, details->>'started_by' AS started_by, starts_at AS started_at, (details->>'completed_at')::timestamptz AS completed_at,
              closed_at, details->>'closed_reason' AS closed_reason, (details->>'demo')::boolean AS demo, details->'reason_i18n' AS reason_i18n
         FROM visit_records WHERE record_type = 'roll_call' ORDER BY id`,
    );
    expect(checks.map((c) => ({ ...c, started_at: iso(c.started_at), closed_at: iso(c.closed_at) }))).toEqual([
      { id: 7, lodge_id: 'camp-a', event_id: event.lion, reason: 'Lion near Camp A', started_by: 'system', started_at: at(36), completed_at: null, closed_at: at(37),
        closed_reason: 'all_clear', demo: false, reason_i18n: { sw: 'Simba karibu na kambi' } },
      { id: 9, lodge_id: 'camp-a', event_id: null, reason: 'Safety check at Camp A', started_by: 'desk1', started_at: at(38), completed_at: null, closed_at: null,
        closed_reason: null, demo: false, reason_i18n: null },
    ]);
    // The reminder job that was queued for roll call 7 still finds it.
    const reminder = await one("SELECT c.details->>'reason' AS reason FROM notification_jobs j JOIN visit_records c ON c.record_type = 'roll_call' AND j.kind = 'rollcall-' || c.id WHERE j.id = $1", [job]);
    expect(reminder.reason).toBe('Lion near Camp A');

    const answers = await rows(
      `SELECT check_id, tourist_id, status, details->>'channel' AS channel, (details->>'responded_at')::timestamptz AS responded_at, details->>'marked_by' AS marked_by, sos_event_id
         FROM visit_records WHERE record_type = 'roll_call_response' ORDER BY check_id, tourist_id`,
    );
    expect(answers.map((a) => ({ ...a, responded_at: iso(a.responded_at) }))).toEqual([
      { check_id: 7, tourist_id: tourist.one, status: 'safe', channel: 'app', responded_at: at(39), marked_by: null, sos_event_id: null },
      { check_id: 7, tourist_id: tourist.two, status: 'help', channel: 'sms', responded_at: at(40), marked_by: null, sos_event_id: event.sos },
      { check_id: 9, tourist_id: tourist.one, status: 'pending', channel: null, responded_at: null, marked_by: null, sos_event_id: null },
      { check_id: 9, tourist_id: tourist.three, status: 'safe', channel: 'host', responded_at: at(41), marked_by: 'desk1', sos_event_id: null },
    ]);
  });

  it('moves traveller alerts and escort requests in their old order', async () => {
    const alerts = await rows(
      `SELECT area_id, tourist_id, event_id, details->>'level' AS level, details->>'title_en' AS title_en, details->>'title_sw' AS title_sw, details->>'body_en' AS body_en,
              details->>'body_sw' AS body_sw, details->'actions_en' AS actions_en, details->'actions_sw' AS actions_sw, details->>'place' AS place, created_at, ends_at AS expires_at,
              (details->>'demo')::boolean AS demo, details->'content' AS content
         FROM visit_records WHERE record_type = 'alert' ORDER BY id`,
    );
    expect(alerts.map((a) => ({ ...a, created_at: iso(a.created_at), expires_at: iso(a.expires_at) }))).toEqual([
      { area_id: AREA, tourist_id: tourist.one, event_id: event.lion, level: 'danger', title_en: 'Lion nearby', title_sw: 'Simba karibu', body_en: 'Stay inside', body_sw: 'Kaa ndani',
        actions_en: ['Stay in your tent'], actions_sw: ['Kaa hemani'], place: 'Camp A', created_at: at(34), expires_at: at(58), demo: false, content: { fr: { title: 'Lion' } } },
      { area_id: AREA, tourist_id: null, event_id: null, level: 'info', title_en: 'Road closed', title_sw: 'Barabara imefungwa', body_en: 'Use the north gate',
        body_sw: 'Tumia lango la kaskazini', actions_en: [], actions_sw: [], place: null, created_at: at(35), expires_at: null, demo: true, content: null },
    ]);

    const escorts = await rows(
      `SELECT tourist_id, lodge_id, details->>'from_place' AS from_place, details->>'to_key' AS to_key, details->>'to_text' AS to_text, (details->>'people')::int AS people,
              details->>'note' AS note, status, details->>'escort_name' AS escort_name, details->>'accepted_by' AS accepted_by, (details->>'accepted_at')::timestamptz AS accepted_at,
              closed_at AS done_at, (details->>'cancelled_at')::timestamptz AS cancelled_at, created_at
         FROM visit_records WHERE record_type = 'escort' ORDER BY id`,
    );
    expect(escorts.map((e) => ({ ...e, accepted_at: iso(e.accepted_at), done_at: iso(e.done_at), created_at: iso(e.created_at) }))).toEqual([
      { tourist_id: tourist.one, lodge_id: 'camp-a', from_place: 'Tent 1', to_key: 'dining', to_text: null, people: 2, note: 'After dark', status: 'done', escort_name: 'Baraka',
        accepted_by: 'desk1', accepted_at: at(43), done_at: at(44), cancelled_at: null, created_at: at(42) },
      { tourist_id: tourist.two, lodge_id: 'camp-a', from_place: 'Tent 2', to_key: 'other', to_text: 'Car park', people: 1, note: null, status: 'requested', escort_name: null,
        accepted_by: null, accepted_at: null, done_at: null, cancelled_at: null, created_at: at(45) },
    ]);
  });

  it('moves tour companies, and re-links groups, their travellers and their activities under the new ids', async () => {
    const companies = await rows("SELECT code AS id, name, details->>'phone' AS phone, (details->>'active')::boolean AS active, (details->>'demo')::boolean AS demo, created_at FROM visit_records WHERE record_type = 'tour_operator' ORDER BY visit_records.id");
    expect(companies.map((c) => ({ ...c, created_at: iso(c.created_at) }))).toEqual([
      { id: 'kilima', name: 'Kilima Safaris', phone: '+255754000400', active: true, demo: true, created_at: at(1) },
      { id: 'idle-co', name: 'Idle & Co', phone: null, active: false, demo: false, created_at: at(2) },
    ]);
    // Staff accounts of a company still point at it, and the link is still enforced.
    expect((await one("SELECT tour_operator_id FROM operators WHERE id = 'guide1'")).tour_operator_id).toBe('kilima');
    await expect(db.query("UPDATE operators SET tour_operator_id = 'no-such-company' WHERE id = 'guide1'")).rejects.toThrow(/foreign key/);

    const groups = await rows(
      `SELECT id, tour_operator_id, name, guide_id, area_id, zone_id, details->>'kind' AS kind, details->>'day' AS day, ends_at, status, starts_at AS entered_at, entry_zone_id,
              details->>'entry_method' AS entry_method, entry_attempt_id, (details->>'declared_count')::int AS declared_count, closed_at AS returned_at,
              details->>'created_by' AS created_by, created_at, (details->>'demo')::boolean AS demo FROM visit_records WHERE record_type = 'tour_group' ORDER BY id`,
    );
    const [drive, walk] = groups as [Record<string, unknown>, Record<string, unknown>];
    const plain = (g: Record<string, unknown>) => Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'id').map(([k, v]) => [k, iso(v)]));
    expect(plain(drive)).toEqual({
      tour_operator_id: 'kilima', name: 'Morning drive', guide_id: 'guide1', area_id: AREA, zone_id: zone.road, kind: 'game_drive', day: '2026-03-01', ends_at: at(50), status: 'back',
      entered_at: at(47), entry_zone_id: zone.road, entry_method: 'manual', entry_attempt_id: null, declared_count: 5, returned_at: at(49), created_by: 'guide1', created_at: at(46), demo: false,
    });
    expect(plain(walk)).toEqual({
      tour_operator_id: 'kilima', name: 'Walking safari', guide_id: 'guide1', area_id: AREA, zone_id: zone.trail, kind: 'walking_safari', day: '2026-03-01', ends_at: at(57), status: 'in_park',
      entered_at: at(51), entry_zone_id: zone.trail, entry_method: 'face', entry_attempt_id: 3, declared_count: 4, returned_at: null, created_by: 'guide1', created_at: at(48), demo: true,
    });

    const members = await rows("SELECT group_id, tourist_id, created_at AS added_at, closed_at AS left_at FROM visit_records WHERE record_type = 'tour_group_member' ORDER BY group_id, tourist_id");
    expect(members.map((m) => ({ ...m, added_at: iso(m.added_at), left_at: iso(m.left_at) }))).toEqual([
      { group_id: drive.id, tourist_id: tourist.one, added_at: at(46), left_at: at(49) },
      { group_id: walk.id, tourist_id: tourist.two, added_at: at(48), left_at: null },
      { group_id: walk.id, tourist_id: tourist.three, added_at: at(48), left_at: null },
    ]);

    const activities = await rows(
      `SELECT tourist_id, lodge_id, area_id, zone_id, details->>'kind' AS kind, (details->>'people')::int AS people, starts_at, ends_at, closed_at AS returned_at,
              (details->>'cancelled_at')::timestamptz AS cancelled_at, details->>'created_by' AS created_by, created_at, tour_group_id
         FROM visit_records WHERE record_type = 'activity' ORDER BY id`,
    );
    expect(activities.map((a) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, iso(v)])))).toEqual([
      { tourist_id: tourist.one, lodge_id: 'camp-a', area_id: AREA, zone_id: zone.road, kind: 'game_drive', people: 2, starts_at: at(52), ends_at: at(54), returned_at: at(53),
        cancelled_at: null, created_by: 'tourist', created_at: at(52), tour_group_id: null },
      { tourist_id: null, lodge_id: null, area_id: AREA, zone_id: zone.trail, kind: 'walking_safari', people: 4, starts_at: at(51), ends_at: at(57), returned_at: null,
        cancelled_at: null, created_by: 'guide1', created_at: at(51), tour_group_id: walk.id },
    ]);
  });

  it('still enforces the rules the separate tables had', async () => {
    const fails = (sql: string, params: unknown[], pattern: RegExp) => expect(db.query(sql, params)).rejects.toThrow(pattern);
    // One open roll call per lodge, one open escort per guest, one membership per traveller and group.
    await fails(
      `INSERT INTO visit_records (record_type, lodge_id, starts_at, details) VALUES ('roll_call', 'camp-a', now(), '{"reason": "Again", "started_by": "desk1", "demo": false}')`,
      [], /visit_records_roll_call_open_idx/,
    );
    await fails(
      `INSERT INTO visit_records (record_type, tourist_id, lodge_id, status, details) VALUES ('escort', $1, 'camp-a', 'requested', '{"from_place": "Tent 2", "to_key": "bar", "people": 1}')`,
      [tourist.two], /visit_records_escort_open_idx/,
    );
    await fails(
      "INSERT INTO visit_records (record_type, group_id, tourist_id) SELECT 'tour_group_member', group_id, tourist_id FROM visit_records WHERE record_type = 'tour_group_member' LIMIT 1",
      [], /visit_records_member_idx/,
    );
    await fails("INSERT INTO visit_records (record_type, check_id, tourist_id, status) VALUES ('roll_call_response', 7, $1, 'safe')", [tourist.one], /visit_records_response_idx/);
    // Values each kind of record needs, and the values it may take.
    await fails(`INSERT INTO visit_records (record_type, lodge_id, starts_at, details) VALUES ('roll_call', 'camp-a', now(), '{"started_by": "desk1", "demo": false}')`, [], /visit_records_roll_call_check/);
    await fails(
      `INSERT INTO visit_records (record_type, tourist_id, lodge_id, status, details) VALUES ('escort', $1, 'camp-a', 'requested', '{"from_place": "Tent 3", "to_key": "pool", "people": 1}')`,
      [tourist.three], /visit_records_escort_check/,
    );
    await fails("INSERT INTO visit_records (record_type, name) VALUES ('newsletter', 'x')", [], /record_type/);
    // Gate: one permission per guide and gate, one face profile per person, and no entry without a known guide.
    await fails("INSERT INTO gate_records (record_type, staff_id, zone_id, active, actor_id) VALUES ('permission', 'guide1', $1, true, 'admin')", [zone.trail], /gate_records_permission_idx/);
    await fails(
      "INSERT INTO gate_records (record_type, staff_id, active, actor_id, details) VALUES ('face_profile', 'guide1', true, 'admin', $1)",
      [JSON.stringify({ profile_version: VERSION, model_id: 'm', encrypted_template: 'x', consent_at: at(22), enrollment_kind: 'live' })], /gate_records_face_profile_idx/,
    );
    await fails(
      `INSERT INTO gate_records (record_type, zone_id, actor_id, status, tourist_count, details)
       VALUES ('attempt', $1, 'neema', 'allowed', 0, '{"claimed_staff_id": "ghost", "reason": "authorized", "identity_confirmed": true, "method": "credentials"}')`,
      [zone.trail], /gate_records_attempt_allowed_check/,
    );
    await fails(
      `INSERT INTO gate_records (record_type, uid, attempt_id, zone_id, staff_id, actor_id, tourist_count, status, expires_at, details)
       VALUES ('open_command', gen_random_uuid(), 3, $1, 'guide1', 'neema', 4, 'reserved', now(), $2)`,
      [zone.trail, JSON.stringify({ challenge_id: SESSION, profile_version: VERSION, mode: 'simulated' })], /challenge_id/,
    );
    // Incident actions: an action id from a phone or browser is accepted once.
    await fails(`INSERT INTO system_records (record_type, event_id, actor, action, details) VALUES ('event_action', $1, 'admin', 'note', '{"client_action_id": "ca-1"}')`, [event.lion], /client_action_id/);
    // The values a kind of record may take are still checked when they sit in "details".
    await fails(
      `INSERT INTO gate_records (record_type, uid, actor_id, zone_id, tourist_count, status, expires_at, details)
       VALUES ('face_session', gen_random_uuid(), 'neema', $1, 1, 'waving', now(), '{"direction": 1, "frame_hashes": [], "frames": 0}')`,
      [zone.trail], /gate_records_face_session_check/,
    );
    await fails(
      `INSERT INTO visit_records (record_type, area_id, zone_id, tourist_id, starts_at, ends_at, details) VALUES ('activity', $1, $2, $3, now(), now() + interval '1 hour', '{"kind": "game_drive", "people": 99, "created_by": "tourist"}')`,
      [AREA, zone.road, tourist.three], /visit_records_activity_check/,
    );
    await fails(`INSERT INTO system_records (record_type, job_id, details) VALUES ('send_attempt', $1, '{"outcome": "lost", "started_at": "2026-03-01T10:00:00Z"}')`, [job], /system_records_send_attempt_check/);
    await fails(`INSERT INTO system_records (record_type, key, details) VALUES ('setting', 'simulator_paused', '{"value": false}')`, [], /system_records_record_type_key/);
    await fails("INSERT INTO system_records (record_type, key) VALUES ('setting', 'empty_setting')", [], /system_records_setting_value_check/);
  });
});
