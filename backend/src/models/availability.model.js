const db = require('../config/db');
const { CLINIC_TZ } = require('../config/clinic');

// Recurring weekly rules, one-off blocked time, and per-type appointment
// durations (see db/migrations/001_init.sql). Bookable slots are computed on
// demand from these by services/slotGenerator.service.js, so a change here
// shows up in search right away (sprint log #74-75, #419-420, #272).

const RULE_COLUMNS = `id, day_of_week,
  to_char(start_time, 'HH24:MI') AS start_time,
  to_char(end_time, 'HH24:MI') AS end_time,
  to_char(effective_until, 'YYYY-MM-DD') AS effective_until`;

async function getRecurringRules(providerId) {
  const result = await db.query(
    `SELECT ${RULE_COLUMNS} FROM availability_rules WHERE provider_id = $1 ORDER BY day_of_week, start_time`,
    [providerId]
  );
  return result.rows;
}

// Replaces all of a provider's weekly rules in one transaction.
// rules: [{ dayOfWeek, startTime 'HH:MM', endTime 'HH:MM', effectiveUntil 'YYYY-MM-DD' | null }]
async function setRecurringRules(providerId, rules) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM availability_rules WHERE provider_id = $1', [providerId]);
    for (const r of rules) {
      await client.query(
        `INSERT INTO availability_rules (provider_id, day_of_week, start_time, end_time, effective_until)
         VALUES ($1, $2, $3, $4, $5)`,
        [providerId, r.dayOfWeek, r.startTime, r.endTime, r.effectiveUntil || null]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return getRecurringRules(providerId);
}

// Booked future appointments that fall outside the given weekly hours, so the
// provider can be warned (they are NOT cancelled automatically).
async function countBookedOutsideRules(providerId) {
  const result = await db.query(
    `SELECT count(*)::int AS n FROM appointments a
     WHERE a.provider_id = $1 AND a.status = 'booked' AND a.start_at > now()
       AND NOT EXISTS (
         SELECT 1 FROM availability_rules r
         WHERE r.provider_id = a.provider_id
           AND r.day_of_week = EXTRACT(DOW FROM a.start_at AT TIME ZONE '${CLINIC_TZ}')
           AND (r.effective_until IS NULL OR (a.start_at AT TIME ZONE '${CLINIC_TZ}')::date <= r.effective_until)
           AND (a.start_at AT TIME ZONE '${CLINIC_TZ}')::time >= r.start_time
           AND (a.end_at AT TIME ZONE '${CLINIC_TZ}')::time <= r.end_time)`,
    [providerId]
  );
  return result.rows[0].n;
}

// Supervising Physicians of a PA, with their weekly rules (sprint log #421-424).
async function getSupervisorRules(paId) {
  const result = await db.query(
    `SELECT p.id AS physician_id, p.name AS physician_name, r.day_of_week,
            to_char(r.start_time, 'HH24:MI') AS start_time, to_char(r.end_time, 'HH24:MI') AS end_time,
            to_char(r.effective_until, 'YYYY-MM-DD') AS effective_until
     FROM staff_relationships sr
     JOIN accounts p ON p.id = sr.physician_id AND p.role = 'physician' AND p.status = 'active'
     LEFT JOIN availability_rules r ON r.provider_id = p.id
     WHERE sr.staff_id = $1
     ORDER BY p.name, r.day_of_week, r.start_time`,
    [paId]
  );
  const byPhysician = new Map();
  for (const row of result.rows) {
    if (!byPhysician.has(row.physician_id)) {
      byPhysician.set(row.physician_id, { id: row.physician_id, name: row.physician_name, rules: [] });
    }
    if (row.day_of_week !== null) {
      byPhysician.get(row.physician_id).rules.push({
        day_of_week: row.day_of_week, start_time: row.start_time, end_time: row.end_time, effective_until: row.effective_until,
      });
    }
  }
  return [...byPhysician.values()];
}

async function addBlockedTime(providerId, { start, end, reason }) {
  const result = await db.query(
    `INSERT INTO blocked_time (provider_id, start_at, end_at, reason) VALUES ($1, $2, $3, $4)
     RETURNING id, start_at, end_at, reason`,
    [providerId, start, end, reason || null]
  );
  return result.rows[0];
}

// Blocked time that ends after `from` (default: now), soonest first.
async function getBlockedTime(providerId, { from = new Date() } = {}) {
  const result = await db.query(
    `SELECT id, start_at, end_at, reason FROM blocked_time
     WHERE provider_id = $1 AND end_at > $2 ORDER BY start_at`,
    [providerId, from]
  );
  return result.rows;
}

async function removeBlockedTime(providerId, blockId) {
  const result = await db.query('DELETE FROM blocked_time WHERE id = $1 AND provider_id = $2', [blockId, providerId]);
  return result.rowCount > 0;
}

// Booked appointments a new block overlaps (warned about, not auto-cancelled).
async function countBookedDuring(providerId, start, end) {
  const result = await db.query(
    `SELECT count(*)::int AS n FROM appointments
     WHERE provider_id = $1 AND status = 'booked' AND start_at < $3 AND end_at > $2`,
    [providerId, start, end]
  );
  return result.rows[0].n;
}

// Every appointment type, with this provider's length for it (null = default).
async function getAppointmentDurations(providerId) {
  const result = await db.query(
    `SELECT t.id AS appointment_type_id, t.name, d.duration_minutes
     FROM appointment_types t
     LEFT JOIN provider_appointment_durations d ON d.appointment_type_id = t.id AND d.provider_id = $1
     ORDER BY t.name`,
    [providerId]
  );
  return result.rows;
}

// durations: [{ appointmentTypeId, minutes }] — upserted (sprint log #118-120).
async function setAppointmentDurations(providerId, durations) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    for (const d of durations) {
      await client.query(
        `INSERT INTO provider_appointment_durations (provider_id, appointment_type_id, duration_minutes)
         VALUES ($1, $2, $3)
         ON CONFLICT (provider_id, appointment_type_id) DO UPDATE SET duration_minutes = EXCLUDED.duration_minutes`,
        [providerId, d.appointmentTypeId, d.minutes]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return getAppointmentDurations(providerId);
}

async function appointmentTypeIds() {
  const result = await db.query('SELECT id FROM appointment_types');
  return new Set(result.rows.map((r) => r.id));
}

async function findProvider(providerId) {
  const result = await db.query(
    `SELECT id, name, role, specialty FROM accounts
     WHERE id = $1 AND role IN ('physician', 'physician_assistant', 'nurse')`,
    [providerId]
  );
  return result.rows[0] || null;
}

module.exports = {
  getRecurringRules,
  setRecurringRules,
  countBookedOutsideRules,
  getSupervisorRules,
  addBlockedTime,
  getBlockedTime,
  removeBlockedTime,
  countBookedDuring,
  getAppointmentDurations,
  setAppointmentDurations,
  appointmentTypeIds,
  findProvider,
};
