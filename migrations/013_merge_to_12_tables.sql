-- Safe Savannah AI: merge the schema into 12 tables.
--
-- Nine tables are kept as they are (operators, tourists, areas, safety_zones, cameras, lodges, events,
-- detections, notification_jobs). The 25 small tables around them are folded into three typed tables,
-- where the record_type column says what each row is:
--
--   system_records  settings, migration history, the incident action log, send attempts, mock SMS,
--                   simulated calls, the USSD/voice session log and the gate audit logs
--   gate_records    gate permissions, face profiles, gate checks, face sessions, open commands and
--                   the gate controller's state
--   visit_records   traveller alerts, roll calls and answers, night escorts, activities, tour operators,
--                   tour groups and their members
--
-- The live zone state of each camera (zone_status) becomes a JSON column on cameras.
-- Every existing row is copied to its new home before the old table is dropped.

-- ===================================================================== 1. system_records
CREATE TABLE system_records (
  id                bigserial PRIMARY KEY,
  record_type       text NOT NULL CHECK (record_type IN (
                      'setting',                -- runtime flag (was app_flags)
                      'migration',              -- applied migration file (was schema_migrations)
                      'event_action',           -- incident timeline entry (was event_actions)
                      'send_attempt',           -- one try at sending a notification (was notification_attempts)
                      'mock_sms',               -- message "sent" by the mock SMS adapter (was mock_sms_messages)
                      'simulated_call',         -- simulated voice call (was simulated_calls)
                      'channel_session',        -- USSD / voice session step (was channel_log)
                      'gate_permission_audit',  -- gate permission change (was gate_permission_audit)
                      'face_audit',             -- face enrolment or erasure (was staff_face_audit)
                      'gate_station_audit'      -- gate station chosen (was gate_station_audit)
                    )),
  -- setting / migration
  key               text,
  value             jsonb,
  -- what the record is about
  event_id          bigint REFERENCES events(id) ON DELETE CASCADE,
  job_id            bigint REFERENCES notification_jobs(id) ON DELETE CASCADE,
  staff_id          text REFERENCES operators(id),
  zone_id           bigint REFERENCES safety_zones(id),
  -- who did it: an operator id or 'system:…' on incident actions; always an operator on audits
  actor             text,
  actor_id          text REFERENCES operators(id),
  action            text,
  channel           text,
  note              text,                       -- action note, or the detail of a send attempt
  client_action_id  text UNIQUE,
  -- send attempts
  outcome           text,
  http_status       integer,
  started_at        timestamptz,
  -- messages and sessions
  recipient_alias   text,
  to_number         text,
  body              text,                       -- mock SMS text, or the script of a simulated call
  session_id        text,
  phone             text,
  input             text,
  response          text,
  simulated         boolean,
  -- audits
  active            boolean,
  expires_at        timestamptz,
  enrollment_kind   text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (record_type, key),
  CONSTRAINT system_records_setting_check CHECK (
    record_type NOT IN ('setting', 'migration') OR key IS NOT NULL),
  CONSTRAINT system_records_setting_value_check CHECK (
    record_type <> 'setting' OR value IS NOT NULL),
  CONSTRAINT system_records_event_action_check CHECK (
    record_type <> 'event_action' OR (
      event_id IS NOT NULL AND actor IS NOT NULL AND action IS NOT NULL
      AND action IN ('opened', 'acknowledged', 'handoff', 'note', 'closed', 'dismissed', 'sms_resend_requested')
      AND (channel IS NULL OR channel IN ('radio', 'phone', 'in_person', 'ussd', 'dashboard', 'sms')))),
  CONSTRAINT system_records_send_attempt_check CHECK (
    record_type <> 'send_attempt' OR (
      job_id IS NOT NULL AND started_at IS NOT NULL AND outcome IS NOT NULL
      AND outcome IN ('accepted', 'transient', 'ambiguous', 'rejected'))),
  CONSTRAINT system_records_mock_sms_check CHECK (
    record_type <> 'mock_sms' OR (recipient_alias IS NOT NULL AND to_number IS NOT NULL AND body IS NOT NULL)),
  CONSTRAINT system_records_simulated_call_check CHECK (
    record_type <> 'simulated_call' OR (to_number IS NOT NULL AND body IS NOT NULL)),
  CONSTRAINT system_records_channel_session_check CHECK (
    record_type <> 'channel_session' OR (channel IS NOT NULL AND channel IN ('ussd', 'voice') AND simulated IS NOT NULL)),
  CONSTRAINT system_records_gate_permission_audit_check CHECK (
    record_type <> 'gate_permission_audit' OR (
      staff_id IS NOT NULL AND zone_id IS NOT NULL AND active IS NOT NULL AND actor_id IS NOT NULL)),
  CONSTRAINT system_records_face_audit_check CHECK (
    record_type <> 'face_audit' OR (
      staff_id IS NOT NULL AND actor_id IS NOT NULL AND action IS NOT NULL AND action IN ('enrolled', 'erased')
      AND (enrollment_kind IS NULL OR enrollment_kind IN ('live', 'reference_photo', 'demo_photo')))),
  CONSTRAINT system_records_gate_station_audit_check CHECK (
    record_type <> 'gate_station_audit' OR (zone_id IS NOT NULL AND actor_id IS NOT NULL))
);

-- Incident actions keep their ids; the other rows are numbered after them, in their old order.
INSERT INTO system_records (id, record_type, event_id, actor, action, channel, note, client_action_id, created_at, updated_at)
  SELECT id, 'event_action', event_id, actor, action, channel, note, client_action_id, created_at, created_at
    FROM event_actions ORDER BY id;
SELECT setval(pg_get_serial_sequence('system_records', 'id'), GREATEST((SELECT COALESCE(max(id), 0) FROM system_records), 1),
              (SELECT count(*) > 0 FROM system_records));

INSERT INTO system_records (record_type, key, value, created_at, updated_at)
  SELECT 'setting', key, value, updated_at, updated_at FROM app_flags ORDER BY key;

INSERT INTO system_records (record_type, job_id, started_at, outcome, http_status, note, created_at, updated_at)
  SELECT 'send_attempt', job_id, started_at, outcome, http_status, detail, finished_at, finished_at
    FROM notification_attempts ORDER BY id;

INSERT INTO system_records (record_type, recipient_alias, to_number, body, created_at, updated_at)
  SELECT 'mock_sms', recipient_alias, to_number, body, created_at, created_at FROM mock_sms_messages ORDER BY id;

INSERT INTO system_records (record_type, job_id, to_number, body, created_at, updated_at)
  SELECT 'simulated_call', job_id, to_number, script, created_at, created_at FROM simulated_calls ORDER BY id;

INSERT INTO system_records (record_type, channel, session_id, phone, input, response, simulated, created_at, updated_at)
  SELECT 'channel_session', channel, session_id, phone, input, response, simulated, created_at, created_at
    FROM channel_log ORDER BY id;

INSERT INTO system_records (record_type, staff_id, zone_id, active, expires_at, actor_id, created_at, updated_at)
  SELECT 'gate_permission_audit', staff_id, zone_id, active, expires_at, actor_id, created_at, created_at
    FROM gate_permission_audit ORDER BY id;

INSERT INTO system_records (record_type, staff_id, actor_id, action, enrollment_kind, created_at, updated_at)
  SELECT 'face_audit', staff_id, actor_id, action, enrollment_kind, created_at, created_at
    FROM staff_face_audit ORDER BY id;

INSERT INTO system_records (record_type, zone_id, actor_id, created_at, updated_at)
  SELECT 'gate_station_audit', zone_id, actor_id, created_at, created_at FROM gate_station_audit ORDER BY id;

-- The migration history moves in too (the table is absent only if this file is run by hand).
DO $$
BEGIN
  IF to_regclass('schema_migrations') IS NOT NULL THEN
    INSERT INTO system_records (record_type, key, created_at, updated_at)
      SELECT 'migration', name, applied_at, applied_at FROM schema_migrations ORDER BY name;
    DROP TABLE schema_migrations;
  END IF;
END $$;

CREATE INDEX system_records_event_idx ON system_records (event_id, created_at) WHERE record_type = 'event_action';
-- A repeated acknowledge can never create a second acknowledgement row.
CREATE UNIQUE INDEX system_records_one_ack ON system_records (event_id)
  WHERE record_type = 'event_action' AND action = 'acknowledged';
CREATE INDEX system_records_attempt_idx ON system_records (created_at DESC) WHERE record_type = 'send_attempt';
CREATE INDEX system_records_attempt_job_idx ON system_records (job_id, started_at) WHERE record_type = 'send_attempt';
CREATE INDEX system_records_type_idx ON system_records (record_type, id DESC);

DROP TABLE event_actions, app_flags, notification_attempts, mock_sms_messages, simulated_calls, channel_log,
           gate_permission_audit, staff_face_audit, gate_station_audit;

-- ===================================================================== 2. cameras.zone_status
-- Live state of each zone rule (armed / alerting / awaiting_clear / awaiting_close), keyed by zone id:
--   { "guest-path-a": { "zone_label": …, "state": …, "in_zone": …, "streak": …, "clear_ms": …, "updated_at": … } }
ALTER TABLE cameras ADD COLUMN zone_status jsonb NOT NULL DEFAULT '{}';
UPDATE cameras c SET zone_status = s.states
  FROM (SELECT camera_id,
               jsonb_object_agg(zone_id, jsonb_build_object(
                 'zone_label', zone_label, 'state', state, 'in_zone', in_zone,
                 'streak', streak, 'clear_ms', clear_ms, 'updated_at', updated_at)) AS states
          FROM zone_status GROUP BY camera_id) s
 WHERE s.camera_id = c.id;
DROP TABLE zone_status;

-- ===================================================================== 3. gate_records
CREATE TABLE gate_records (
  id                     bigserial PRIMARY KEY,
  record_type            text NOT NULL CHECK (record_type IN (
                           'permission',        -- a staff member may pass one gate (was staff_gate_permissions)
                           'face_profile',      -- a staff member's enrolled face (was staff_face_profiles)
                           'attempt',           -- one gate check and its decision (was gate_access_attempts)
                           'face_session',      -- a face-recognition session at the gate (was face_gate_challenges)
                           'open_command',      -- a command to open the gate (was gate_open_commands)
                           'controller_state'   -- the last state the gate controller reported (was gate_controller_state)
                         )),
  uid                    uuid UNIQUE,           -- public id of a face session or an open command
  zone_id                bigint REFERENCES safety_zones(id),
  staff_id               text REFERENCES operators(id),
  -- The admin who granted or enrolled, the attendant who checked, or the signed-in gate station.
  actor_id               text REFERENCES operators(id),
  active                 boolean,
  expires_at             timestamptz,
  tourist_count          integer CHECK (tourist_count BETWEEN 0 AND 60),
  profile_version        uuid,                  -- version of the face profile (on the profile, session and command)
  -- face profile
  model_id               text,
  encrypted_template     text,
  consent_at             timestamptz,
  enrollment_kind        text,
  -- attempt
  claimed_staff_id       text,
  decision               text,
  reason                 text,
  identity_confirmed     boolean,
  method                 text,
  face_similarity        real,
  reviewed_by            text REFERENCES operators(id),
  reviewed_at            timestamptz,
  review_note            text,
  -- face session
  direction              integer,
  phase                  text,
  base_yaw               real,
  last_frame_at          timestamptz,
  frame_hashes           jsonb,
  frames                 integer,
  minimum_similarity     real,
  trusted_liveness_at    timestamptz,
  trusted_liveness_hash  text,
  -- open command
  challenge_id           uuid UNIQUE,           -- uid of the face session that led to the command
  attempt_id             bigint REFERENCES gate_records(id),
  mode                   text,
  status                 text,
  not_after              timestamptz,
  accepted_at            timestamptz,
  opened_at              timestamptz,
  closed_at              timestamptz,
  close_after            timestamptz,
  error_code             text,
  -- controller state
  state                  text,
  safety_ready           boolean,
  observed_at            timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gate_records_permission_check CHECK (
    record_type <> 'permission' OR (
      staff_id IS NOT NULL AND zone_id IS NOT NULL AND active IS NOT NULL AND actor_id IS NOT NULL)),
  CONSTRAINT gate_records_face_profile_check CHECK (
    record_type <> 'face_profile' OR (
      staff_id IS NOT NULL AND profile_version IS NOT NULL AND model_id IS NOT NULL AND active IS NOT NULL
      AND actor_id IS NOT NULL
      AND (NOT active OR encrypted_template IS NOT NULL)
      AND enrollment_kind IS NOT NULL AND enrollment_kind IN ('live', 'reference_photo', 'demo_photo')
      AND (enrollment_kind = 'demo_photo' OR consent_at IS NOT NULL))),
  CONSTRAINT gate_records_attempt_check CHECK (
    record_type <> 'attempt' OR (
      zone_id IS NOT NULL AND claimed_staff_id IS NOT NULL AND actor_id IS NOT NULL
      AND decision IS NOT NULL AND decision IN ('allowed', 'denied')
      AND reason IS NOT NULL AND reason IN (
        'authorized', 'invalid_credentials', 'no_permission', 'identity_unconfirmed', 'face_authorized',
        'face_unknown', 'face_ambiguous', 'face_changed', 'face_liveness_failed', 'face_not_enrolled')
      AND identity_confirmed IS NOT NULL
      AND method IS NOT NULL AND method IN ('credentials', 'face')
      AND tourist_count IS NOT NULL)),
  CONSTRAINT gate_records_attempt_allowed_check CHECK (
    record_type <> 'attempt' OR decision <> 'allowed'
    OR (staff_id IS NOT NULL AND identity_confirmed AND reason IN ('authorized', 'face_authorized'))),
  CONSTRAINT gate_records_face_session_check CHECK (
    record_type <> 'face_session' OR (
      uid IS NOT NULL AND actor_id IS NOT NULL AND zone_id IS NOT NULL AND tourist_count IS NOT NULL
      AND direction IS NOT NULL AND direction IN (-1, 1)
      AND phase IS NOT NULL AND phase IN ('approach', 'turn', 'return', 'complete', 'denied')
      AND frame_hashes IS NOT NULL AND frames IS NOT NULL AND expires_at IS NOT NULL)),
  CONSTRAINT gate_records_open_command_check CHECK (
    record_type <> 'open_command' OR (
      uid IS NOT NULL AND challenge_id IS NOT NULL AND attempt_id IS NOT NULL AND zone_id IS NOT NULL
      AND staff_id IS NOT NULL AND profile_version IS NOT NULL AND actor_id IS NOT NULL AND tourist_count IS NOT NULL
      AND mode IS NOT NULL AND mode IN ('simulated', 'http')
      AND status IS NOT NULL AND status IN ('reserved', 'sending', 'accepted', 'open', 'closed', 'failed', 'unknown')
      AND not_after IS NOT NULL)),
  CONSTRAINT gate_records_controller_state_check CHECK (
    record_type <> 'controller_state' OR (
      zone_id IS NOT NULL AND state IS NOT NULL AND state IN ('closed', 'open', 'fault', 'opening')
      AND safety_ready IS NOT NULL AND observed_at IS NOT NULL))
);

-- Gate checks keep their ids (tour groups and open commands point at them).
INSERT INTO gate_records (id, record_type, zone_id, claimed_staff_id, staff_id, actor_id, decision, reason, identity_confirmed,
                          method, tourist_count, face_similarity, reviewed_by, reviewed_at, review_note, created_at, updated_at)
  SELECT id, 'attempt', zone_id, claimed_staff_id, staff_id, checked_by, decision, reason, identity_confirmed,
         method, tourist_count, face_similarity, reviewed_by, reviewed_at, review_note, created_at, COALESCE(reviewed_at, created_at)
    FROM gate_access_attempts ORDER BY id;
SELECT setval(pg_get_serial_sequence('gate_records', 'id'), GREATEST((SELECT COALESCE(max(id), 0) FROM gate_records), 1),
              (SELECT count(*) > 0 FROM gate_records));

INSERT INTO gate_records (record_type, staff_id, zone_id, active, expires_at, actor_id, created_at, updated_at)
  SELECT 'permission', staff_id, zone_id, active, expires_at, updated_by, updated_at, updated_at
    FROM staff_gate_permissions ORDER BY staff_id, zone_id;

INSERT INTO gate_records (record_type, staff_id, profile_version, model_id, encrypted_template, active, consent_at, actor_id,
                          enrollment_kind, created_at, updated_at)
  SELECT 'face_profile', staff_id, version, model_id, encrypted_template, active, consent_at, enrolled_by,
         enrollment_kind, updated_at, updated_at
    FROM staff_face_profiles ORDER BY staff_id;

INSERT INTO gate_records (record_type, uid, actor_id, zone_id, tourist_count, direction, phase, staff_id, profile_version, base_yaw,
                          last_frame_at, frame_hashes, frames, minimum_similarity, trusted_liveness_at, trusted_liveness_hash,
                          expires_at, created_at, updated_at)
  SELECT 'face_session', id, actor_id, zone_id, tourist_count, direction, phase, staff_id, profile_version, base_yaw,
         last_frame_at, frame_hashes, frames, minimum_similarity, trusted_liveness_at, trusted_liveness_hash,
         expires_at, created_at, created_at
    FROM face_gate_challenges ORDER BY created_at, id;

INSERT INTO gate_records (record_type, uid, challenge_id, attempt_id, zone_id, staff_id, profile_version, actor_id, tourist_count,
                          mode, status, not_after, accepted_at, opened_at, closed_at, close_after, error_code, created_at, updated_at)
  SELECT 'open_command', id, challenge_id, attempt_id, zone_id, staff_id, profile_version, actor_id, tourist_count,
         mode, status, not_after, accepted_at, opened_at, closed_at, close_after, error_code, created_at, created_at
    FROM gate_open_commands ORDER BY created_at, id;

INSERT INTO gate_records (record_type, zone_id, state, safety_ready, observed_at, created_at, updated_at)
  SELECT 'controller_state', zone_id, state, safety_ready, observed_at, updated_at, updated_at
    FROM gate_controller_state ORDER BY zone_id;

CREATE UNIQUE INDEX gate_records_permission_idx ON gate_records (staff_id, zone_id) WHERE record_type = 'permission';
CREATE UNIQUE INDEX gate_records_face_profile_idx ON gate_records (staff_id) WHERE record_type = 'face_profile';
CREATE UNIQUE INDEX gate_records_controller_state_idx ON gate_records (zone_id) WHERE record_type = 'controller_state';
CREATE INDEX gate_records_attempt_recent_idx ON gate_records (created_at DESC) WHERE record_type = 'attempt';
CREATE INDEX gate_records_attempt_subject_idx ON gate_records (claimed_staff_id, created_at DESC) WHERE record_type = 'attempt';
CREATE INDEX gate_records_attempt_guard_idx ON gate_records (actor_id, created_at DESC) WHERE record_type = 'attempt';
CREATE INDEX gate_records_attempt_pending_idx ON gate_records (created_at DESC)
  WHERE record_type = 'attempt' AND decision = 'denied' AND reviewed_at IS NULL;
CREATE INDEX gate_records_session_station_idx ON gate_records (actor_id, created_at DESC) WHERE record_type = 'face_session';
CREATE INDEX gate_records_command_zone_idx ON gate_records (zone_id, created_at DESC) WHERE record_type = 'open_command';
CREATE INDEX gate_records_command_attempt_idx ON gate_records (attempt_id) WHERE record_type = 'open_command';

-- Tour groups move to visit_records in the next section. Release their link to the old gate-check table
-- so that it can be dropped; the new table links to gate_records instead.
ALTER TABLE tour_groups DROP CONSTRAINT tour_groups_entry_attempt_id_fkey;

DROP TABLE gate_open_commands, face_gate_challenges, gate_access_attempts, staff_gate_permissions, staff_face_profiles,
           gate_controller_state;

-- ===================================================================== 4. visit_records
CREATE TABLE visit_records (
  id                bigserial PRIMARY KEY,
  record_type       text NOT NULL CHECK (record_type IN (
                      'alert',               -- a notice shown to travellers (was tourist_alerts)
                      'roll_call',           -- a lodge asks its guests "Are you safe?" (was guest_checks)
                      'roll_call_response',  -- one guest's answer to a roll call (was guest_check_responses)
                      'escort',              -- a night escort request at a lodge (was escort_requests)
                      'activity',            -- guests out on a drive, walk or picnic (was guest_activities)
                      'tour_operator',       -- a tour company (was tour_operators)
                      'tour_group',          -- a group a tour company takes into the park (was tour_groups)
                      'tour_group_member'    -- a traveller in a tour group (was tour_group_members)
                    )),
  code              text UNIQUE CHECK (code ~ '^[a-z0-9-]{2,40}$'),          -- a tour operator's id, e.g. 'kilima-safaris'
  area_id           text REFERENCES areas(id),
  lodge_id          text REFERENCES lodges(id),
  zone_id           bigint REFERENCES safety_zones(id),
  tourist_id        bigint REFERENCES tourists(id),                          -- on an alert, NULL = everyone in the area
  event_id          bigint REFERENCES events(id),
  check_id          bigint REFERENCES visit_records(id) ON DELETE CASCADE,   -- response -> its roll call
  group_id          bigint REFERENCES visit_records(id) ON DELETE CASCADE,   -- member -> their tour group
  tour_group_id     bigint REFERENCES visit_records(id),                     -- activity -> the tour group it belongs to
  tour_operator_id  text REFERENCES visit_records(code),                     -- tour group -> its tour operator
  guide_id          text REFERENCES operators(id),
  name              text,
  phone             text,
  active            boolean,
  demo              boolean,
  status            text,
  kind              text CHECK (kind IN ('game_drive', 'walking_safari', 'picnic', 'sundowner', 'other')),
  people            integer CHECK (people BETWEEN 1 AND 60),
  note              text,
  -- alert
  level             text,
  title_en          text,
  title_sw          text,
  body_en           text,
  body_sw           text,
  actions_en        jsonb,
  actions_sw        jsonb,
  content           jsonb,                    -- { "fr": { "title": …, "body": …, "actions": [...] }, … }
  place             text,
  expires_at        timestamptz,
  -- roll call
  reason            text,
  reason_i18n       jsonb,                    -- { "fr": "Lion près de …", … }
  started_by        text,                     -- 'system' or the operator id
  started_at        timestamptz,
  completed_at      timestamptz,              -- every guest answered
  closed_at         timestamptz,
  closed_reason     text,
  -- roll call response
  channel           text,
  responded_at      timestamptz,
  marked_by         text,
  sos_event_id      bigint REFERENCES events(id),
  -- escort
  from_place        text,                     -- e.g. "Tent 7"
  to_key            text,
  to_text           text,                     -- free text when to_key = 'other'
  escort_name       text,                     -- who is coming
  accepted_by       text,                     -- operator id
  accepted_at       timestamptz,
  done_at           timestamptz,
  -- activity and tour group
  starts_at         timestamptz,
  ends_at           timestamptz,              -- expected back by
  returned_at       timestamptz,
  cancelled_at      timestamptz,
  created_by        text,                     -- 'tourist', 'seed', 'gate:<guide>' or the operator id who logged it
  day               date,                     -- park-local date of a tour group's visit
  entered_at        timestamptz,
  entry_zone_id     bigint REFERENCES safety_zones(id),
  entry_method      text,
  entry_attempt_id  bigint REFERENCES gate_records(id),
  declared_count    integer CHECK (declared_count BETWEEN 0 AND 60),
  -- tour group member
  left_at           timestamptz,              -- the traveller left the group themselves
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- Columns that link or mean different things per type stay empty on every other type.
  CONSTRAINT visit_records_columns_check CHECK (
    (code IS NOT NULL) = (record_type = 'tour_operator')
    AND (check_id IS NULL OR record_type = 'roll_call_response')
    AND (group_id IS NULL OR record_type = 'tour_group_member')
    AND (tour_group_id IS NULL OR record_type = 'activity')
    AND (tour_operator_id IS NULL OR record_type = 'tour_group')
    AND (status IS NULL OR record_type IN ('roll_call_response', 'escort', 'tour_group'))),
  CONSTRAINT visit_records_alert_check CHECK (
    record_type <> 'alert' OR (
      area_id IS NOT NULL AND level IS NOT NULL AND level IN ('info', 'advisory', 'warning', 'danger', 'clear')
      AND title_en IS NOT NULL AND title_sw IS NOT NULL AND body_en IS NOT NULL AND body_sw IS NOT NULL
      AND actions_en IS NOT NULL AND actions_sw IS NOT NULL AND demo IS NOT NULL)),
  CONSTRAINT visit_records_roll_call_check CHECK (
    record_type <> 'roll_call' OR (
      lodge_id IS NOT NULL AND reason IS NOT NULL AND started_by IS NOT NULL AND started_at IS NOT NULL AND demo IS NOT NULL
      AND (closed_reason IS NULL OR closed_reason IN ('all_clear', 'host', 'replaced')))),
  CONSTRAINT visit_records_roll_call_response_check CHECK (
    record_type <> 'roll_call_response' OR (
      check_id IS NOT NULL AND tourist_id IS NOT NULL
      AND status IS NOT NULL AND status IN ('pending', 'safe', 'help')
      AND (channel IS NULL OR channel IN ('app', 'sms', 'host')))),
  CONSTRAINT visit_records_escort_check CHECK (
    record_type <> 'escort' OR (
      tourist_id IS NOT NULL AND lodge_id IS NOT NULL AND from_place IS NOT NULL
      AND to_key IS NOT NULL AND to_key IN ('dining', 'reception', 'bar', 'room', 'other')
      AND people IS NOT NULL
      AND status IS NOT NULL AND status IN ('requested', 'accepted', 'done', 'cancelled'))),
  CONSTRAINT visit_records_activity_check CHECK (
    record_type <> 'activity' OR (
      area_id IS NOT NULL AND zone_id IS NOT NULL AND kind IS NOT NULL AND people IS NOT NULL
      AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at AND created_by IS NOT NULL
      AND (tourist_id IS NOT NULL OR tour_group_id IS NOT NULL))),
  CONSTRAINT visit_records_tour_operator_check CHECK (
    record_type <> 'tour_operator' OR (name IS NOT NULL AND active IS NOT NULL AND demo IS NOT NULL)),
  CONSTRAINT visit_records_tour_group_check CHECK (
    record_type <> 'tour_group' OR (
      tour_operator_id IS NOT NULL AND name IS NOT NULL AND area_id IS NOT NULL AND kind IS NOT NULL
      AND day IS NOT NULL AND ends_at IS NOT NULL
      AND status IS NOT NULL AND status IN ('planned', 'in_park', 'back', 'cancelled')
      AND (entry_method IS NULL OR entry_method IN ('face', 'credentials', 'manual'))
      AND created_by IS NOT NULL AND demo IS NOT NULL)),
  CONSTRAINT visit_records_tour_group_member_check CHECK (
    record_type <> 'tour_group_member' OR (group_id IS NOT NULL AND tourist_id IS NOT NULL))
);

-- Roll calls keep their ids: their SMS jobs are labelled 'rollcall-<id>'.
INSERT INTO visit_records (id, record_type, lodge_id, event_id, reason, reason_i18n, started_by, started_at, completed_at, closed_at,
                           closed_reason, demo, created_at)
  SELECT id, 'roll_call', lodge_id, event_id, reason, reason_i18n, started_by, started_at, completed_at, closed_at,
         closed_reason, demo, started_at
    FROM guest_checks ORDER BY id;
SELECT setval(pg_get_serial_sequence('visit_records', 'id'), GREATEST((SELECT COALESCE(max(id), 0) FROM visit_records), 1),
              (SELECT count(*) > 0 FROM visit_records));

INSERT INTO visit_records (record_type, check_id, tourist_id, status, channel, responded_at, marked_by, sos_event_id, created_at)
  SELECT 'roll_call_response', r.check_id, r.tourist_id, r.status, r.channel, r.responded_at, r.marked_by, r.sos_event_id, c.started_at
    FROM guest_check_responses r JOIN guest_checks c ON c.id = r.check_id ORDER BY r.check_id, r.tourist_id;

INSERT INTO visit_records (record_type, code, name, phone, active, demo, created_at)
  SELECT 'tour_operator', id, name, phone, active, demo, created_at FROM tour_operators ORDER BY created_at, id;

-- Every other record gets a new id from the shared sequence, in its old order. Tour groups are looked up
-- by their old id while their travellers and activities are copied.
CREATE TEMP TABLE moved_tour_groups ON COMMIT DROP AS
  SELECT g.id AS old_id, nextval(pg_get_serial_sequence('visit_records', 'id')) AS new_id
    FROM (SELECT id FROM tour_groups ORDER BY id) g;

INSERT INTO visit_records (id, record_type, tour_operator_id, name, guide_id, area_id, zone_id, kind, day, ends_at, status, entered_at,
                           entry_zone_id, entry_method, entry_attempt_id, declared_count, returned_at, created_by, demo, created_at)
  SELECT m.new_id, 'tour_group', g.tour_operator_id, g.name, g.guide_id, g.area_id, g.zone_id, g.kind, g.day, g.ends_at, g.status, g.entered_at,
         g.entry_zone_id, g.entry_method, g.entry_attempt_id, g.declared_count, g.returned_at, g.created_by, g.demo, g.created_at
    FROM tour_groups g JOIN moved_tour_groups m ON m.old_id = g.id ORDER BY g.id;

INSERT INTO visit_records (record_type, group_id, tourist_id, left_at, created_at)
  SELECT 'tour_group_member', m.new_id, x.tourist_id, x.left_at, x.added_at
    FROM tour_group_members x JOIN moved_tour_groups m ON m.old_id = x.group_id ORDER BY x.group_id, x.added_at, x.tourist_id;

INSERT INTO visit_records (record_type, tourist_id, lodge_id, from_place, to_key, to_text, people, note, status, escort_name, accepted_by,
                           accepted_at, done_at, cancelled_at, created_at)
  SELECT 'escort', tourist_id, lodge_id, from_place, to_key, to_text, people, note, status, escort_name, accepted_by,
         accepted_at, done_at, cancelled_at, created_at
    FROM escort_requests ORDER BY id;

INSERT INTO visit_records (record_type, tourist_id, lodge_id, area_id, zone_id, kind, people, starts_at, ends_at, returned_at, cancelled_at,
                           created_by, tour_group_id, created_at)
  SELECT 'activity', a.tourist_id, a.lodge_id, a.area_id, a.zone_id, a.kind, a.people, a.starts_at, a.ends_at, a.returned_at, a.cancelled_at,
         a.created_by, m.new_id, a.created_at
    FROM guest_activities a LEFT JOIN moved_tour_groups m ON m.old_id = a.tour_group_id ORDER BY a.id;

INSERT INTO visit_records (record_type, area_id, tourist_id, event_id, level, title_en, title_sw, body_en, body_sw, actions_en, actions_sw,
                           content, place, expires_at, demo, created_at)
  SELECT 'alert', area_id, tourist_id, event_id, level, title_en, title_sw, body_en, body_sw, actions_en, actions_sw,
         content, place, expires_at, demo, created_at
    FROM tourist_alerts ORDER BY id;

CREATE INDEX visit_records_alert_area_idx ON visit_records (area_id, created_at DESC) WHERE record_type = 'alert';
CREATE INDEX visit_records_event_idx ON visit_records (event_id) WHERE event_id IS NOT NULL;
-- One open roll call per lodge.
CREATE UNIQUE INDEX visit_records_roll_call_open_idx ON visit_records (lodge_id) WHERE record_type = 'roll_call' AND closed_at IS NULL;
CREATE INDEX visit_records_roll_call_lodge_idx ON visit_records (lodge_id, started_at DESC) WHERE record_type = 'roll_call';
CREATE UNIQUE INDEX visit_records_response_idx ON visit_records (check_id, tourist_id) WHERE record_type = 'roll_call_response';
CREATE INDEX visit_records_response_tourist_idx ON visit_records (tourist_id) WHERE record_type = 'roll_call_response';
-- One open escort request per guest at a time.
CREATE UNIQUE INDEX visit_records_escort_open_idx ON visit_records (tourist_id)
  WHERE record_type = 'escort' AND status IN ('requested', 'accepted');
CREATE INDEX visit_records_escort_lodge_idx ON visit_records (lodge_id, created_at DESC) WHERE record_type = 'escort';
CREATE INDEX visit_records_activity_live_idx ON visit_records (area_id, zone_id)
  WHERE record_type = 'activity' AND returned_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX visit_records_activity_tourist_idx ON visit_records (tourist_id, created_at DESC) WHERE record_type = 'activity';
CREATE INDEX visit_records_activity_lodge_idx ON visit_records (lodge_id, created_at DESC) WHERE record_type = 'activity';
CREATE INDEX visit_records_activity_group_idx ON visit_records (tour_group_id) WHERE tour_group_id IS NOT NULL;
CREATE INDEX visit_records_group_operator_idx ON visit_records (tour_operator_id, day DESC) WHERE record_type = 'tour_group';
CREATE INDEX visit_records_group_guide_idx ON visit_records (guide_id, day)
  WHERE record_type = 'tour_group' AND status IN ('planned', 'in_park');
CREATE UNIQUE INDEX visit_records_member_idx ON visit_records (group_id, tourist_id) WHERE record_type = 'tour_group_member';
CREATE INDEX visit_records_member_tourist_idx ON visit_records (tourist_id)
  WHERE record_type = 'tour_group_member' AND left_at IS NULL;

-- Staff accounts of a tour company now point at its row here.
ALTER TABLE operators DROP CONSTRAINT operators_tour_operator_id_fkey;
ALTER TABLE operators ADD CONSTRAINT operators_tour_operator_id_fkey FOREIGN KEY (tour_operator_id) REFERENCES visit_records(code);

DROP TABLE tour_group_members, guest_activities, tour_groups, tour_operators, guest_check_responses, guest_checks, escort_requests,
           tourist_alerts;
