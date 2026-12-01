const db = require('../config/db');
const { CLINIC_TZ } = require('../config/clinic');

// Reads ONLY the de-identified view (migration 003) and the aggregated
// survey_results table, never accounts/appointments directly.
const LABEL = {
  physician: 'provider_name',
  day: `to_char(start_at AT TIME ZONE '${CLINIC_TZ}', 'FMDay')`,
  type: 'appointment_type',
};
const LOCAL_DATE = (col) => `(${col} AT TIME ZONE '${CLINIC_TZ}')::date`;

// Rate = no-shows / (completed + no-shows). Cancelled appointments are excluded.
async function noShowRate({ groupBy, from, to }) {
  const params = [];
  let dateFilter = '';
  if (from && to) {
    params.push(from, to);
    dateFilter = `AND ${LOCAL_DATE('start_at')} BETWEEN $1::date AND $2::date`;
  }
  const result = await db.query(
    `SELECT ${LABEL[groupBy]} AS label,
            COUNT(*) FILTER (WHERE status = 'no_show')::int AS no_shows,
            COUNT(*)::int AS total_appointments,
            ROUND(100.0 * COUNT(*) FILTER (WHERE status = 'no_show') / COUNT(*), 1)::float AS no_show_rate_pct
     FROM analyst_appointments
     WHERE status IN ('completed', 'no_show') ${dateFilter}
     GROUP BY 1
     ORDER BY no_show_rate_pct DESC, label`,
    params
  );
  return result.rows;
}

// Appointments per week, Monday-start weeks in clinic time (sprint log #253-256).
// basis 'booked' = the week the booking was made (created_at);
// basis 'visit'  = the week the visit takes place (start_at).
// Every week in the range is returned, so empty weeks show as 0 (#256).
// `total` counts every booking; status columns split it up.
async function appointmentsPerWeek({ from, to, basis }) {
  const col = basis === 'visit' ? 'start_at' : 'created_at'; // fixed choice, never user text
  const result = await db.query(
    `WITH weeks AS (
       SELECT generate_series(date_trunc('week', $1::date), date_trunc('week', $2::date), interval '1 week')::date AS week_start
     ),
     counts AS (
       SELECT date_trunc('week', ${LOCAL_DATE(col)})::date AS week_start,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'booked')::int AS upcoming,
              COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
              COUNT(*) FILTER (WHERE status = 'no_show')::int AS no_show,
              COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
       FROM analyst_appointments
       WHERE ${LOCAL_DATE(col)} BETWEEN $1::date AND $2::date
       GROUP BY 1
     )
     SELECT to_char(w.week_start, 'YYYY-MM-DD') AS week_start,
            to_char(w.week_start + 6, 'YYYY-MM-DD') AS week_end,
            COALESCE(c.total, 0) AS total, COALESCE(c.upcoming, 0) AS upcoming,
            COALESCE(c.completed, 0) AS completed, COALESCE(c.no_show, 0) AS no_show,
            COALESCE(c.cancelled, 0) AS cancelled
     FROM weeks w LEFT JOIN counts c USING (week_start)
     ORDER BY w.week_start`,
    [from, to]
  );
  return result.rows;
}

// Raw (de-identified) appointment rows, filtered and paginated (sprint log #242-246).
// No appointment or patient ids: just what the analyst needs to analyze.
const RAW_COLUMNS = `
  to_char(start_at AT TIME ZONE '${CLINIC_TZ}', 'YYYY-MM-DD') AS visit_date,
  to_char(start_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS start_time,
  (EXTRACT(EPOCH FROM (end_at - start_at)) / 60)::int AS duration_minutes,
  appointment_type, provider_name, provider_specialty, status, booked_by, requires_sign_off,
  to_char(created_at AT TIME ZONE '${CLINIC_TZ}', 'YYYY-MM-DD') AS booked_on`;

function rawFilters({ from, to, status, appointmentType, providerId, bookedBy }) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (from) add(`${LOCAL_DATE('start_at')} >= ?::date`, from);
  if (to) add(`${LOCAL_DATE('start_at')} <= ?::date`, to);
  if (status) add('status = ?', status);
  if (appointmentType) add('appointment_type = ?', appointmentType);
  if (providerId) add('provider_id = ?', providerId);
  if (bookedBy) add('booked_by = ?', bookedBy);
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

async function rawAppointments(filters, { limit, offset }) {
  const { sql, params } = rawFilters(filters);
  const [rows, count] = await Promise.all([
    db.query(
      `SELECT ${RAW_COLUMNS} FROM analyst_appointments ${sql}
       ORDER BY start_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    ),
    db.query(`SELECT count(*)::int AS n FROM analyst_appointments ${sql}`, params),
  ]);
  return { rows: rows.rows, total: count.rows[0].n };
}

// Choices for the raw-data filters. Provider ids are staff, not patients.
async function rawFilterOptions() {
  const [providers, types] = await Promise.all([
    db.query('SELECT DISTINCT provider_id AS id, provider_name AS name FROM analyst_appointments ORDER BY provider_name'),
    db.query('SELECT DISTINCT appointment_type AS name FROM analyst_appointments ORDER BY appointment_type'),
  ]);
  return {
    providers: providers.rows,
    appointmentTypes: types.rows.map((r) => r.name),
    statuses: ['booked', 'completed', 'no_show', 'cancelled'],
    bookedBy: ['patient', 'receptionist'],
  };
}

// Aggregated survey scores per period (sprint log #237-241, #388).
// survey_results holds averages + counts only, never individual answers.
async function surveyPeriods({ from, to }) {
  const result = await db.query(
    `SELECT to_char(period_start, 'YYYY-MM-DD') AS period_start,
            to_char(period_end, 'YYYY-MM-DD') AS period_end,
            respondent_role, avg_score::float AS avg_score, response_count
     FROM survey_results
     WHERE ($1::date IS NULL OR period_end >= $1::date)
       AND ($2::date IS NULL OR period_start <= $2::date)
     ORDER BY period_start, respondent_role`,
    [from || null, to || null]
  );
  return result.rows;
}

module.exports = { noShowRate, appointmentsPerWeek, rawAppointments, rawFilterOptions, surveyPeriods };
