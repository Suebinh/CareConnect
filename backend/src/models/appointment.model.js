const db = require('../config/db');
const { CLINIC_TZ } = require('../config/clinic');

//
// `status` is one of: booked | completed | no_show | cancelled.
// `booked_by` is one of: patient | receptionist.
// `requires_sign_off` / `signed_off_at` support the PA-co-sign workflow.

// Choices for booking/waitlist forms: bookable providers, appointment types,
// and the specialties those providers cover. No patient data.
async function findOptions() {
  const providers = await db.query(
    `SELECT id, name, role, specialty FROM accounts
     WHERE role IN ('physician', 'physician_assistant') AND status = 'active'
     ORDER BY name`
  );
  const types = await db.query('SELECT id, name FROM appointment_types ORDER BY name');
  const specialties = [...new Set(providers.rows.map((p) => p.specialty).filter(Boolean))].sort();
  return { providers: providers.rows, appointmentTypes: types.rows, specialties };
}

// A patient's upcoming (not yet started, not cancelled) appointments, soonest first.
// patientId must always come from the session, never a URL param (CLAUDE.md HIPAA note).
// Scheduling details only: no visit notes, no other patients.
async function findByPatient(patientId) {
  const result = await db.query(
    `SELECT a.id,
            to_char(a.start_at AT TIME ZONE '${CLINIC_TZ}', 'YYYY-MM-DD') AS date,
            to_char(a.start_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS start_time,
            to_char(a.end_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS end_time,
            a.status, a.start_at,
            a.provider_id, a.appointment_type_id,
            t.name AS appointment_type,
            prov.name AS provider_name,
            prov.role AS provider_role,
            prov.specialty AS provider_specialty
     FROM appointments a
     JOIN accounts prov ON prov.id = a.provider_id
     JOIN appointment_types t ON t.id = a.appointment_type_id
     WHERE a.patient_id = $1
       AND a.status = 'booked'
       AND a.start_at >= now()
     ORDER BY a.start_at`,
    [patientId]
  );
  return result.rows;
}

// The care team for an appointment: its own provider, plus anyone linked to
// that provider in staff_relationships (supervising Physician, supervised
// PA/Nurse, or a Nurse who supports them). Used to gate status changes,
// sign-off, and visit notes. $2 = the logged-in staff member's id.
const CARE_TEAM = `(a.provider_id = $2 OR EXISTS (
    SELECT 1 FROM staff_relationships sr
    WHERE (sr.physician_id = $2 AND sr.staff_id = a.provider_id)
       OR (sr.staff_id = $2 AND sr.physician_id = a.provider_id)))`;

// A booked, future appointment that can still be moved. patientId limits it
// to that patient's own (null = any, for the Receptionist).
async function findReschedulable(id, patientId = null) {
  const result = await db.query(
    `SELECT id, patient_id, provider_id, appointment_type_id FROM appointments
     WHERE id = $1 AND status = 'booked' AND start_at > now() AND ($2::int IS NULL OR patient_id = $2)`,
    [id, patientId]
  );
  return result.rows[0] || null;
}

// One appointment, only if `staffId` is on its care team. Null otherwise
// (callers answer with the same generic 404 either way, so nothing leaks).
async function findForCareTeam(id, staffId) {
  const result = await db.query(
    `SELECT a.id, a.patient_id, a.provider_id, a.appointment_type_id, a.start_at, a.end_at, a.status,
            a.checked_in_at, a.requires_sign_off, a.signed_off_at, a.start_at <= now() AS has_started,
            prov.role AS provider_role
     FROM appointments a JOIN accounts prov ON prov.id = a.provider_id
     WHERE a.id = $1 AND ${CARE_TEAM}`,
    [id, staffId]
  );
  return result.rows[0] || null;
}

// Is staffId allowed to see providerId's schedule? (self or linked)
async function isOnCareTeamOf(providerId, staffId) {
  if (providerId === staffId) return true;
  const result = await db.query(
    `SELECT 1 FROM staff_relationships
     WHERE (physician_id = $1 AND staff_id = $2) OR (physician_id = $2 AND staff_id = $1) LIMIT 1`,
    [providerId, staffId]
  );
  return result.rowCount > 0;
}

// One provider's appointments for one clinic day (sprint log #88, #428).
// Cancelled visits are included so the provider can see what was freed.
async function findByProviderAndDate(providerId, date) {
  const result = await db.query(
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
     FROM appointments a
     JOIN accounts prov ON prov.id = a.provider_id
     JOIN accounts pt ON pt.id = a.patient_id
     JOIN appointment_types t ON t.id = a.appointment_type_id
     LEFT JOIN accounts so ON so.id = a.signed_off_by
     WHERE a.provider_id = $1
       AND a.start_at >= (($2::date)::timestamp AT TIME ZONE '${CLINIC_TZ}')
       AND a.start_at <  (($2::date + 1)::timestamp AT TIME ZONE '${CLINIC_TZ}')
     ORDER BY a.start_at`,
    [providerId, date]
  );
  return result.rows;
}

// Set completed / no_show / cancelled (sprint log #96, #438). The controller
// validates the transition; `fromStatus` makes this a compare-and-set so two
// people changing the same visit at once can't both win. Returns the row or null.
async function updateStatus(id, { fromStatus, toStatus }) {
  const result = await db.query(
    `UPDATE appointments SET status = $3
     WHERE id = $1 AND status = $2
     RETURNING id, patient_id, provider_id, appointment_type_id, start_at, end_at, status`,
    [id, fromStatus, toStatus]
  );
  return result.rows[0] || null;
}

// Cancel a future booked appointment in one atomic UPDATE, so two cancels
// (or a cancel racing a status change) can't both succeed. Pass patientId to
// limit it to that patient's own appointment (HIPAA: a patient can never
// touch someone else's). Returns the cancelled row, or null if nothing matched.
async function cancel(id, { patientId = null } = {}) {
  const result = await db.query(
    `UPDATE appointments SET status = 'cancelled'
     WHERE id = $1
       AND status = 'booked'
       AND start_at > now()
       AND ($2::int IS NULL OR patient_id = $2)
     RETURNING id, patient_id, provider_id, appointment_type_id, start_at, end_at`,
    [id, patientId]
  );
  return result.rows[0] || null;
}

// Receptionist check-in. Only today's (clinic time zone) booked, not-yet-
// checked-in appointments. Returns the updated row, or null if it didn't qualify.
async function checkIn(id, receptionistId) {
  const result = await db.query(
    `UPDATE appointments SET checked_in_at = now(), checked_in_by = $2
     WHERE id = $1
       AND status = 'booked'
       AND checked_in_at IS NULL
       AND (start_at AT TIME ZONE '${CLINIC_TZ}')::date = (now() AT TIME ZONE '${CLINIC_TZ}')::date
     RETURNING id, to_char(checked_in_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS checked_in_time`,
    [id, receptionistId]
  );
  return result.rows[0] || null;
}

// Undo a mistaken check-in (wrong patient clicked). Only while still 'booked'.
async function undoCheckIn(id) {
  const result = await db.query(
    `UPDATE appointments SET checked_in_at = NULL, checked_in_by = NULL
     WHERE id = $1 AND status = 'booked' AND checked_in_at IS NOT NULL
     RETURNING id`,
    [id]
  );
  return result.rows[0] || null;
}

// Supervising Physician co-signs a completed PA-led visit (sprint log #276,
// #443). Only a Physician linked to that PA in staff_relationships, only once.
// Returns the row, or null if it doesn't qualify.
async function signOff(id, physicianId) {
  const result = await db.query(
    `UPDATE appointments a SET signed_off_at = now(), signed_off_by = $2
     WHERE a.id = $1
       AND a.requires_sign_off AND a.signed_off_at IS NULL AND a.status = 'completed'
       AND EXISTS (SELECT 1 FROM staff_relationships sr WHERE sr.physician_id = $2 AND sr.staff_id = a.provider_id)
     RETURNING a.id, a.signed_off_at`,
    [id, physicianId]
  );
  return result.rows[0] || null;
}

module.exports = {
  findOptions,
  findByPatient,
  findReschedulable,
  findForCareTeam,
  isOnCareTeamOf,
  findByProviderAndDate,
  updateStatus,
  cancel,
  checkIn,
  undoCheckIn,
  signOff,
};
