-- Slim the three merged tables. Nothing the app does changes, and no row or value is lost.
--
-- system_records, gate_records and visit_records each hold several kinds of record (record_type says
-- which). After migration 013 every field of every kind was its own column, so most columns were
-- empty on most rows: 30, 47 and 62 columns. From here on a table keeps as columns only
--   * its keys and its links to other tables,
--   * the fields that several kinds of record share (a status, a start, an end, a name),
-- and everything that only one kind of record uses sits in one JSON column, "details".
-- That leaves 14, 15 and 23 columns. The rules each kind of record must follow are still enforced by
-- the table: they now read their fields from "details".
--
-- The other nine tables are not touched.

-- ===================================================================== 1. system_records (30 -> 14 columns)
-- details holds:
--   setting                value
--   event_action           channel, client_action_id
--   send_attempt           outcome, http_status, started_at   (the detail of the attempt stays in note)
--   mock_sms               recipient_alias, to_number, body
--   simulated_call         to_number, body
--   channel_session        channel, session_id, phone, input, response, simulated
--   gate_permission_audit  active, expires_at
--   face_audit             enrollment_kind
ALTER TABLE system_records ADD COLUMN details jsonb NOT NULL DEFAULT '{}';

ALTER TABLE system_records
  DROP CONSTRAINT system_records_setting_value_check,
  DROP CONSTRAINT system_records_event_action_check,
  DROP CONSTRAINT system_records_send_attempt_check,
  DROP CONSTRAINT system_records_mock_sms_check,
  DROP CONSTRAINT system_records_simulated_call_check,
  DROP CONSTRAINT system_records_channel_session_check,
  DROP CONSTRAINT system_records_gate_permission_audit_check,
  DROP CONSTRAINT system_records_face_audit_check;
DROP INDEX system_records_attempt_job_idx;

UPDATE system_records SET details =
  jsonb_strip_nulls(jsonb_build_object(
    'channel', channel, 'client_action_id', client_action_id,
    'outcome', outcome, 'http_status', http_status, 'started_at', started_at,
    'recipient_alias', recipient_alias, 'to_number', to_number, 'body', body,
    'session_id', session_id, 'phone', phone, 'input', input, 'response', response, 'simulated', simulated,
    'active', active, 'expires_at', expires_at, 'enrollment_kind', enrollment_kind))
  -- A setting's value is kept exactly as it is, whatever JSON it holds.
  || CASE WHEN record_type = 'setting' THEN jsonb_build_object('value', value) ELSE '{}'::jsonb END;

ALTER TABLE system_records
  DROP COLUMN value, DROP COLUMN channel, DROP COLUMN client_action_id,
  DROP COLUMN outcome, DROP COLUMN http_status, DROP COLUMN started_at,
  DROP COLUMN recipient_alias, DROP COLUMN to_number, DROP COLUMN body,
  DROP COLUMN session_id, DROP COLUMN phone, DROP COLUMN input, DROP COLUMN response, DROP COLUMN simulated,
  DROP COLUMN active, DROP COLUMN expires_at, DROP COLUMN enrollment_kind;

ALTER TABLE system_records
  ADD CONSTRAINT system_records_setting_value_check CHECK (
    record_type <> 'setting' OR details ? 'value'),
  ADD CONSTRAINT system_records_event_action_check CHECK (
    record_type <> 'event_action' OR (
      event_id IS NOT NULL AND actor IS NOT NULL AND action IS NOT NULL
      AND action IN ('opened', 'acknowledged', 'handoff', 'note', 'closed', 'dismissed', 'sms_resend_requested')
      AND (details->>'channel' IS NULL OR details->>'channel' IN ('radio', 'phone', 'in_person', 'ussd', 'dashboard', 'sms')))),
  ADD CONSTRAINT system_records_send_attempt_check CHECK (
    record_type <> 'send_attempt' OR (
      job_id IS NOT NULL AND details->>'started_at' IS NOT NULL AND details->>'outcome' IS NOT NULL
      AND details->>'outcome' IN ('accepted', 'transient', 'ambiguous', 'rejected'))),
  ADD CONSTRAINT system_records_mock_sms_check CHECK (
    record_type <> 'mock_sms' OR (
      details->>'recipient_alias' IS NOT NULL AND details->>'to_number' IS NOT NULL AND details->>'body' IS NOT NULL)),
  ADD CONSTRAINT system_records_simulated_call_check CHECK (
    record_type <> 'simulated_call' OR (details->>'to_number' IS NOT NULL AND details->>'body' IS NOT NULL)),
  ADD CONSTRAINT system_records_channel_session_check CHECK (
    record_type <> 'channel_session' OR (
      details->>'channel' IS NOT NULL AND details->>'channel' IN ('ussd', 'voice') AND details->>'simulated' IS NOT NULL)),
  ADD CONSTRAINT system_records_gate_permission_audit_check CHECK (
    record_type <> 'gate_permission_audit' OR (
      staff_id IS NOT NULL AND zone_id IS NOT NULL AND details->>'active' IS NOT NULL AND actor_id IS NOT NULL)),
  ADD CONSTRAINT system_records_face_audit_check CHECK (
    record_type <> 'face_audit' OR (
      staff_id IS NOT NULL AND actor_id IS NOT NULL AND action IS NOT NULL AND action IN ('enrolled', 'erased')
      AND (details->>'enrollment_kind' IS NULL OR details->>'enrollment_kind' IN ('live', 'reference_photo', 'demo_photo'))));

-- An action id from a phone or browser is still accepted once.
CREATE UNIQUE INDEX system_records_client_action_id_idx ON system_records ((details->>'client_action_id')) WHERE record_type = 'event_action';
CREATE INDEX system_records_attempt_job_idx ON system_records (job_id, id) WHERE record_type = 'send_attempt';

COMMENT ON COLUMN system_records.details IS 'Fields only one kind of record uses: a setting''s value, the channel of an incident action, the outcome of a send attempt, the text of a mock SMS, …';
COMMENT ON COLUMN system_records.note IS 'The note on an incident action, or the detail of a send attempt';

-- ===================================================================== 2. gate_records (47 -> 15 columns)
-- status is the state of the record, whatever its kind:
--   attempt           the decision: allowed / denied
--   face_session      the phase: approach / turn / return / complete / denied
--   open_command      reserved / sending / accepted / open / closed / failed / unknown
--   controller_state  what the gate controller reported: closed / open / fault / opening
-- expires_at is when a permission or a face session ends, and the time after which an open command
-- must no longer be sent (was not_after).
-- details holds:
--   face_profile      profile_version, model_id, encrypted_template, consent_at, enrollment_kind
--   attempt           claimed_staff_id, reason, identity_confirmed, method, face_similarity, reviewed_at, review_note
--   face_session      profile_version, direction, base_yaw, last_frame_at, frame_hashes, frames, minimum_similarity,
--                     trusted_liveness_at, trusted_liveness_hash
--   open_command      profile_version, challenge_id, mode, accepted_at, opened_at, closed_at, close_after, error_code
--   controller_state  safety_ready, observed_at
ALTER TABLE gate_records ADD COLUMN details jsonb NOT NULL DEFAULT '{}';

ALTER TABLE gate_records
  DROP CONSTRAINT gate_records_face_profile_check,
  DROP CONSTRAINT gate_records_attempt_check,
  DROP CONSTRAINT gate_records_attempt_allowed_check,
  DROP CONSTRAINT gate_records_face_session_check,
  DROP CONSTRAINT gate_records_open_command_check,
  DROP CONSTRAINT gate_records_controller_state_check;
DROP INDEX gate_records_attempt_subject_idx, gate_records_attempt_pending_idx;

UPDATE gate_records SET
  status = COALESCE(status, decision, phase, state),
  expires_at = COALESCE(expires_at, not_after),
  details =
    jsonb_strip_nulls(jsonb_build_object(
      'profile_version', profile_version, 'model_id', model_id, 'encrypted_template', encrypted_template,
      'consent_at', consent_at, 'enrollment_kind', enrollment_kind,
      'claimed_staff_id', claimed_staff_id, 'reason', reason, 'identity_confirmed', identity_confirmed, 'method', method,
      'face_similarity', face_similarity, 'reviewed_at', reviewed_at, 'review_note', review_note,
      'direction', direction, 'base_yaw', base_yaw, 'last_frame_at', last_frame_at, 'frames', frames,
      'minimum_similarity', minimum_similarity, 'trusted_liveness_at', trusted_liveness_at, 'trusted_liveness_hash', trusted_liveness_hash,
      'challenge_id', challenge_id, 'mode', mode, 'accepted_at', accepted_at, 'opened_at', opened_at, 'closed_at', closed_at,
      'close_after', close_after, 'error_code', error_code,
      'safety_ready', safety_ready, 'observed_at', observed_at))
    || CASE WHEN frame_hashes IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('frame_hashes', frame_hashes) END;

ALTER TABLE gate_records
  DROP COLUMN profile_version, DROP COLUMN model_id, DROP COLUMN encrypted_template, DROP COLUMN consent_at, DROP COLUMN enrollment_kind,
  DROP COLUMN claimed_staff_id, DROP COLUMN decision, DROP COLUMN reason, DROP COLUMN identity_confirmed, DROP COLUMN method,
  DROP COLUMN face_similarity, DROP COLUMN reviewed_at, DROP COLUMN review_note,
  DROP COLUMN direction, DROP COLUMN phase, DROP COLUMN base_yaw, DROP COLUMN last_frame_at, DROP COLUMN frame_hashes, DROP COLUMN frames,
  DROP COLUMN minimum_similarity, DROP COLUMN trusted_liveness_at, DROP COLUMN trusted_liveness_hash,
  DROP COLUMN challenge_id, DROP COLUMN mode, DROP COLUMN not_after, DROP COLUMN accepted_at, DROP COLUMN opened_at, DROP COLUMN closed_at,
  DROP COLUMN close_after, DROP COLUMN error_code,
  DROP COLUMN state, DROP COLUMN safety_ready, DROP COLUMN observed_at;

ALTER TABLE gate_records
  ADD CONSTRAINT gate_records_face_profile_check CHECK (
    record_type <> 'face_profile' OR (
      staff_id IS NOT NULL AND details->>'profile_version' IS NOT NULL AND details->>'model_id' IS NOT NULL AND active IS NOT NULL
      AND actor_id IS NOT NULL
      AND (NOT active OR details->>'encrypted_template' IS NOT NULL)
      AND details->>'enrollment_kind' IS NOT NULL AND details->>'enrollment_kind' IN ('live', 'reference_photo', 'demo_photo')
      AND (details->>'enrollment_kind' = 'demo_photo' OR details->>'consent_at' IS NOT NULL))),
  ADD CONSTRAINT gate_records_attempt_check CHECK (
    record_type <> 'attempt' OR (
      zone_id IS NOT NULL AND details->>'claimed_staff_id' IS NOT NULL AND actor_id IS NOT NULL
      AND status IS NOT NULL AND status IN ('allowed', 'denied')
      AND details->>'reason' IS NOT NULL AND details->>'reason' IN (
        'authorized', 'invalid_credentials', 'no_permission', 'identity_unconfirmed', 'face_authorized',
        'face_unknown', 'face_ambiguous', 'face_changed', 'face_liveness_failed', 'face_not_enrolled')
      AND details->>'identity_confirmed' IS NOT NULL
      AND details->>'method' IS NOT NULL AND details->>'method' IN ('credentials', 'face')
      AND tourist_count IS NOT NULL)),
  ADD CONSTRAINT gate_records_attempt_allowed_check CHECK (
    record_type <> 'attempt' OR status <> 'allowed'
    OR (staff_id IS NOT NULL AND (details->>'identity_confirmed')::boolean AND details->>'reason' IN ('authorized', 'face_authorized'))),
  ADD CONSTRAINT gate_records_face_session_check CHECK (
    record_type <> 'face_session' OR (
      uid IS NOT NULL AND actor_id IS NOT NULL AND zone_id IS NOT NULL AND tourist_count IS NOT NULL
      AND details->>'direction' IS NOT NULL AND details->>'direction' IN ('-1', '1')
      AND status IS NOT NULL AND status IN ('approach', 'turn', 'return', 'complete', 'denied')
      AND jsonb_typeof(details->'frame_hashes') = 'array' AND details->>'frames' IS NOT NULL AND expires_at IS NOT NULL)),
  ADD CONSTRAINT gate_records_open_command_check CHECK (
    record_type <> 'open_command' OR (
      uid IS NOT NULL AND details->>'challenge_id' IS NOT NULL AND attempt_id IS NOT NULL AND zone_id IS NOT NULL
      AND staff_id IS NOT NULL AND details->>'profile_version' IS NOT NULL AND actor_id IS NOT NULL AND tourist_count IS NOT NULL
      AND details->>'mode' IS NOT NULL AND details->>'mode' IN ('simulated', 'http')
      AND status IS NOT NULL AND status IN ('reserved', 'sending', 'accepted', 'open', 'closed', 'failed', 'unknown')
      AND expires_at IS NOT NULL)),
  ADD CONSTRAINT gate_records_controller_state_check CHECK (
    record_type <> 'controller_state' OR (
      zone_id IS NOT NULL AND status IS NOT NULL AND status IN ('closed', 'open', 'fault', 'opening')
      AND details->>'safety_ready' IS NOT NULL AND details->>'observed_at' IS NOT NULL));

-- One open command per face session, as before.
CREATE UNIQUE INDEX gate_records_challenge_id_idx ON gate_records ((details->>'challenge_id')) WHERE record_type = 'open_command';
CREATE INDEX gate_records_attempt_subject_idx ON gate_records ((details->>'claimed_staff_id'), created_at DESC) WHERE record_type = 'attempt';
CREATE INDEX gate_records_attempt_pending_idx ON gate_records (created_at DESC)
  WHERE record_type = 'attempt' AND status = 'denied' AND details->>'reviewed_at' IS NULL;

COMMENT ON COLUMN gate_records.status IS 'attempt: allowed/denied · face_session: its phase · open_command: its status · controller_state: the state the gate reported';
COMMENT ON COLUMN gate_records.expires_at IS 'When a permission or a face session ends; for an open command, the time after which it must not be sent';
COMMENT ON COLUMN gate_records.details IS 'Fields only one kind of record uses: the encrypted face template, the reason for a gate decision, the frames of a face session, the times of an open command, …';

-- ===================================================================== 3. visit_records (62 -> 23 columns)
-- starts_at, ends_at and closed_at are the times every kind of record shares:
--   starts_at   roll_call: when it started (was started_at) · activity: when the guests go out
--               tour_group: when it entered the park (was entered_at)
--   ends_at     activity and tour_group: expected back by · alert: when it expires (was expires_at)
--   closed_at   roll_call: when it was ended · activity and tour_group: when they came back (was returned_at)
--               escort: when it was done (was done_at) · tour_group_member: when the traveller left the group (was left_at)
-- details holds:
--   alert               level, title_en, title_sw, body_en, body_sw, actions_en, actions_sw, content, place, demo
--   roll_call           reason, reason_i18n, started_by, completed_at, closed_reason, demo
--   roll_call_response  channel, responded_at, marked_by
--   escort              from_place, to_key, to_text, people, note, escort_name, accepted_by, accepted_at, cancelled_at
--   activity            kind, people, cancelled_at, created_by
--   tour_operator       phone, active, demo
--   tour_group          kind, day, entry_method, declared_count, created_by, demo
ALTER TABLE visit_records ADD COLUMN details jsonb NOT NULL DEFAULT '{}';

ALTER TABLE visit_records
  DROP CONSTRAINT visit_records_alert_check,
  DROP CONSTRAINT visit_records_roll_call_check,
  DROP CONSTRAINT visit_records_roll_call_response_check,
  DROP CONSTRAINT visit_records_escort_check,
  DROP CONSTRAINT visit_records_activity_check,
  DROP CONSTRAINT visit_records_tour_operator_check,
  DROP CONSTRAINT visit_records_tour_group_check;
DROP INDEX visit_records_roll_call_lodge_idx, visit_records_activity_live_idx, visit_records_group_operator_idx,
           visit_records_group_guide_idx, visit_records_member_tourist_idx;

UPDATE visit_records SET
  starts_at = COALESCE(starts_at, started_at, entered_at),
  ends_at = COALESCE(ends_at, expires_at),
  closed_at = COALESCE(closed_at, returned_at, done_at, left_at),
  details =
    jsonb_strip_nulls(jsonb_build_object(
      'phone', phone, 'active', active, 'demo', demo, 'kind', kind, 'people', people, 'note', note,
      'level', level, 'title_en', title_en, 'title_sw', title_sw, 'body_en', body_en, 'body_sw', body_sw, 'place', place,
      'reason', reason, 'started_by', started_by, 'completed_at', completed_at, 'closed_reason', closed_reason,
      'channel', channel, 'responded_at', responded_at, 'marked_by', marked_by,
      'from_place', from_place, 'to_key', to_key, 'to_text', to_text, 'escort_name', escort_name,
      'accepted_by', accepted_by, 'accepted_at', accepted_at, 'cancelled_at', cancelled_at,
      'created_by', created_by, 'day', day, 'entry_method', entry_method, 'declared_count', declared_count))
    -- Lists and translations are kept exactly as they are.
    || CASE WHEN actions_en IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('actions_en', actions_en) END
    || CASE WHEN actions_sw IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('actions_sw', actions_sw) END
    || CASE WHEN content IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('content', content) END
    || CASE WHEN reason_i18n IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reason_i18n', reason_i18n) END;

ALTER TABLE visit_records
  DROP COLUMN phone, DROP COLUMN active, DROP COLUMN demo, DROP COLUMN kind, DROP COLUMN people, DROP COLUMN note,
  DROP COLUMN level, DROP COLUMN title_en, DROP COLUMN title_sw, DROP COLUMN body_en, DROP COLUMN body_sw,
  DROP COLUMN actions_en, DROP COLUMN actions_sw, DROP COLUMN content, DROP COLUMN place, DROP COLUMN expires_at,
  DROP COLUMN reason, DROP COLUMN reason_i18n, DROP COLUMN started_by, DROP COLUMN started_at, DROP COLUMN completed_at, DROP COLUMN closed_reason,
  DROP COLUMN channel, DROP COLUMN responded_at, DROP COLUMN marked_by,
  DROP COLUMN from_place, DROP COLUMN to_key, DROP COLUMN to_text, DROP COLUMN escort_name, DROP COLUMN accepted_by, DROP COLUMN accepted_at,
  DROP COLUMN done_at, DROP COLUMN returned_at, DROP COLUMN cancelled_at, DROP COLUMN created_by,
  DROP COLUMN day, DROP COLUMN entered_at, DROP COLUMN entry_method, DROP COLUMN declared_count, DROP COLUMN left_at;

ALTER TABLE visit_records
  ADD CONSTRAINT visit_records_alert_check CHECK (
    record_type <> 'alert' OR (
      area_id IS NOT NULL AND details->>'level' IS NOT NULL AND details->>'level' IN ('info', 'advisory', 'warning', 'danger', 'clear')
      AND details->>'title_en' IS NOT NULL AND details->>'title_sw' IS NOT NULL
      AND details->>'body_en' IS NOT NULL AND details->>'body_sw' IS NOT NULL
      AND details ? 'actions_en' AND details ? 'actions_sw' AND details->>'demo' IS NOT NULL)),
  ADD CONSTRAINT visit_records_roll_call_check CHECK (
    record_type <> 'roll_call' OR (
      lodge_id IS NOT NULL AND details->>'reason' IS NOT NULL AND details->>'started_by' IS NOT NULL AND starts_at IS NOT NULL
      AND details->>'demo' IS NOT NULL
      AND (details->>'closed_reason' IS NULL OR details->>'closed_reason' IN ('all_clear', 'host', 'replaced')))),
  ADD CONSTRAINT visit_records_roll_call_response_check CHECK (
    record_type <> 'roll_call_response' OR (
      check_id IS NOT NULL AND tourist_id IS NOT NULL
      AND status IS NOT NULL AND status IN ('pending', 'safe', 'help')
      AND (details->>'channel' IS NULL OR details->>'channel' IN ('app', 'sms', 'host')))),
  ADD CONSTRAINT visit_records_escort_check CHECK (
    record_type <> 'escort' OR (
      tourist_id IS NOT NULL AND lodge_id IS NOT NULL AND details->>'from_place' IS NOT NULL
      AND details->>'to_key' IS NOT NULL AND details->>'to_key' IN ('dining', 'reception', 'bar', 'room', 'other')
      AND details->>'people' IS NOT NULL AND (details->>'people')::int BETWEEN 1 AND 60
      AND status IS NOT NULL AND status IN ('requested', 'accepted', 'done', 'cancelled'))),
  ADD CONSTRAINT visit_records_activity_check CHECK (
    record_type <> 'activity' OR (
      area_id IS NOT NULL AND zone_id IS NOT NULL
      AND details->>'kind' IS NOT NULL AND details->>'kind' IN ('game_drive', 'walking_safari', 'picnic', 'sundowner', 'other')
      AND details->>'people' IS NOT NULL AND (details->>'people')::int BETWEEN 1 AND 60
      AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at AND details->>'created_by' IS NOT NULL
      AND (tourist_id IS NOT NULL OR tour_group_id IS NOT NULL))),
  ADD CONSTRAINT visit_records_tour_operator_check CHECK (
    record_type <> 'tour_operator' OR (name IS NOT NULL AND details->>'active' IS NOT NULL AND details->>'demo' IS NOT NULL)),
  ADD CONSTRAINT visit_records_tour_group_check CHECK (
    record_type <> 'tour_group' OR (
      tour_operator_id IS NOT NULL AND name IS NOT NULL AND area_id IS NOT NULL
      AND details->>'kind' IS NOT NULL AND details->>'kind' IN ('game_drive', 'walking_safari', 'picnic', 'sundowner', 'other')
      AND details->>'day' IS NOT NULL AND ends_at IS NOT NULL
      AND status IS NOT NULL AND status IN ('planned', 'in_park', 'back', 'cancelled')
      AND (details->>'entry_method' IS NULL OR details->>'entry_method' IN ('face', 'credentials', 'manual'))
      AND (details->>'declared_count' IS NULL OR (details->>'declared_count')::int BETWEEN 0 AND 60)
      AND details->>'created_by' IS NOT NULL AND details->>'demo' IS NOT NULL));

CREATE INDEX visit_records_roll_call_lodge_idx ON visit_records (lodge_id, starts_at DESC) WHERE record_type = 'roll_call';
CREATE INDEX visit_records_activity_live_idx ON visit_records (area_id, zone_id)
  WHERE record_type = 'activity' AND closed_at IS NULL AND details->>'cancelled_at' IS NULL;
CREATE INDEX visit_records_group_operator_idx ON visit_records (tour_operator_id, (details->>'day') DESC) WHERE record_type = 'tour_group';
CREATE INDEX visit_records_group_guide_idx ON visit_records (guide_id, (details->>'day'))
  WHERE record_type = 'tour_group' AND status IN ('planned', 'in_park');
CREATE INDEX visit_records_member_tourist_idx ON visit_records (tourist_id)
  WHERE record_type = 'tour_group_member' AND closed_at IS NULL;

COMMENT ON COLUMN visit_records.starts_at IS 'roll_call: when it started · activity: when the guests go out · tour_group: when it entered the park';
COMMENT ON COLUMN visit_records.ends_at IS 'activity and tour_group: expected back by · alert: when it expires';
COMMENT ON COLUMN visit_records.closed_at IS 'roll_call: ended · activity and tour_group: back · escort: done · tour_group_member: left the group';
COMMENT ON COLUMN visit_records.details IS 'Fields only one kind of record uses: the text of an alert, the reason for a roll call, where an escort goes, the day of a tour group, …';
