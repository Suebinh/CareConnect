const db = require('../config/db');
const { CLINIC_TZ } = require('../config/clinic');

// staff_relationships(physician_id, staff_id):
//  - A Nurse supports the providers in physician_id (a Physician or PA).
//  - A Physician supervises the PAs/Nurses in staff_id.
const DIRECTIONS = {
  nurse: { self: 'staff_id', provider: 'physician_id' },
  physician: { self: 'physician_id', provider: 'staff_id' },
};
const SUPPORTED_ROLES = Object.keys(DIRECTIONS);

async function findRelatedSchedule(role, userId, date) {
  const { self, provider } = DIRECTIONS[role]; // fixed constants, never user input

  const providers = await db.query(
    `SELECT prov.id, prov.name, prov.role
     FROM staff_relationships sr JOIN accounts prov ON prov.id = sr.${provider}
     WHERE sr.${self} = $1 ORDER BY prov.name`,
    [userId]
  );

  const appointments = await db.query(
    `SELECT a.id,
            to_char(a.start_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS start_time,
            to_char(a.end_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS end_time,
            to_char(a.checked_in_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS checked_in_time,
            a.status, a.start_at <= now() AS has_started,
            a.requires_sign_off, a.signed_off_at IS NOT NULL AS signed_off, so.name AS signed_off_by_name,
            (SELECT count(*)::int FROM visit_notes n WHERE n.appointment_id = a.id) AS note_count,
            t.name AS appointment_type,
            pt.name AS patient_name,
            prov.id AS provider_id, prov.name AS provider_name, prov.role AS provider_role
     FROM staff_relationships sr
     JOIN accounts prov ON prov.id = sr.${provider}
     JOIN appointments a ON a.provider_id = prov.id
     JOIN accounts pt ON pt.id = a.patient_id
     JOIN appointment_types t ON t.id = a.appointment_type_id
     LEFT JOIN accounts so ON so.id = a.signed_off_by
     WHERE sr.${self} = $1
       AND a.status <> 'cancelled'
       AND a.start_at >= (($2::date)::timestamp AT TIME ZONE '${CLINIC_TZ}')
       AND a.start_at <  (($2::date + 1)::timestamp AT TIME ZONE '${CLINIC_TZ}')
     ORDER BY a.start_at, prov.name`,
    [userId, date]
  );
  return { providers: providers.rows, appointments: appointments.rows };
}

// Receptionist: every provider's appointments for one day, with check-in state.
// Cancelled visits are included (shown struck through) so the front desk can
// see the slot was freed.
async function findClinicSchedule(date) {
  const result = await db.query(
    `SELECT a.id,
            to_char(a.start_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS start_time,
            to_char(a.end_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS end_time,
            to_char(a.checked_in_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS checked_in_time,
            a.status, a.start_at > now() AS is_future, a.confirmed_at IS NOT NULL AS confirmed,
            t.name AS appointment_type,
            pt.name AS patient_name,
            prov.id AS provider_id, prov.name AS provider_name
     FROM appointments a
     JOIN accounts prov ON prov.id = a.provider_id
     JOIN accounts pt ON pt.id = a.patient_id
     JOIN appointment_types t ON t.id = a.appointment_type_id
     WHERE a.start_at >= (($1::date)::timestamp AT TIME ZONE '${CLINIC_TZ}')
       AND a.start_at <  (($1::date + 1)::timestamp AT TIME ZONE '${CLINIC_TZ}')
     ORDER BY a.start_at, prov.name`,
    [date]
  );
  return result.rows;
}

// Live schedule changes (sprint log #431-434): bookings and cancellations on
// the user's own calendar and on every provider they're linked to, newer than
// event id `sinceId`. Written by the trigger in migration 008. No patient names.
async function findChangesSince(userId, sinceId, limit = 20) {
  const result = await db.query(
    `SELECT e.id, e.event_type, e.provider_id, prov.name AS provider_name,
            to_char(e.start_at AT TIME ZONE '${CLINIC_TZ}', 'YYYY-MM-DD') AS date,
            to_char(e.start_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS start_time,
            e.created_at
     FROM schedule_events e JOIN accounts prov ON prov.id = e.provider_id
     WHERE e.id > $2
       AND (e.provider_id = $1 OR EXISTS (
             SELECT 1 FROM staff_relationships sr
             WHERE (sr.physician_id = $1 AND sr.staff_id = e.provider_id)
                OR (sr.staff_id = $1 AND sr.physician_id = e.provider_id)))
     ORDER BY e.id
     LIMIT $3`,
    [userId, sinceId, limit]
  );
  return result.rows;
}

async function latestEventId() {
  const result = await db.query('SELECT COALESCE(max(id), 0)::bigint AS id FROM schedule_events');
  return Number(result.rows[0].id);
}

module.exports = { SUPPORTED_ROLES, findRelatedSchedule, findClinicSchedule, findChangesSince, latestEventId };
