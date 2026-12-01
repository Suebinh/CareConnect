const db = require('../config/db');

// One table for all roles with a `role` column. See db/migrations/001_init.sql.

// Emails are matched case-insensitively and ignoring stray spaces, so
// "Demo.Nurse@Example.com " finds demo.nurse@example.com.
async function findByEmail(email) {
  const result = await db.query('SELECT * FROM accounts WHERE lower(email) = lower(trim($1))', [String(email)]);
  return result.rows[0] || null;
}

async function findById(id) {
  const result = await db.query('SELECT * FROM accounts WHERE id = $1', [id]);
  return result.rows[0] || null;
}

// emailVerified: true for accounts the clinic creates (staff, phone patients),
// false for public sign-ups that still need to click the link (sprint log #289).
async function create({ email, passwordHash, role, name, phone, dateOfBirth, specialty = null, emailVerified = false }) {
  const result = await db.query(
    `INSERT INTO accounts (email, password_hash, role, name, phone, date_of_birth, specialty, email_verified_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() END)
     RETURNING id, email, role, name, phone, specialty, status, created_at`,
    [String(email).trim().toLowerCase(), passwordHash, role, name, phone || null, dateOfBirth || null, specialty || null, emailVerified]
  );
  return result.rows[0];
}

// Name and phone only. Users can't change their own role here.
async function updateProfile(id, { name, phone }) {
  const result = await db.query(
    `UPDATE accounts SET name = $2, phone = $3 WHERE id = $1
     RETURNING id, email, role, name, phone, specialty, status`,
    [id, name, phone || null]
  );
  return result.rows[0] || null;
}

const STAFF_ROLES = ['physician', 'physician_assistant', 'nurse', 'data_analyst', 'receptionist', 'process_manager'];

// Activate / deactivate a staff account (sprint log #366-368). Never touches patients.
async function setStatus(id, status) {
  const result = await db.query(
    `UPDATE accounts SET status = $2 WHERE id = $1 AND role <> 'patient'
     RETURNING id, email, role, name, phone, specialty, status`,
    [id, status]
  );
  return result.rows[0] || null;
}

// Staff accounts (no patients), optionally one role, with their care-team links:
// `linked_provider_ids` = who a PA/Nurse works under (staff_relationships.physician_id).
async function listByRole(role = null) {
  const result = await db.query(
    `SELECT a.id, a.email, a.role, a.name, a.phone, a.specialty, a.status, a.created_at,
            COALESCE(array_agg(sr.physician_id ORDER BY sr.physician_id) FILTER (WHERE sr.physician_id IS NOT NULL), '{}') AS linked_provider_ids
     FROM accounts a
     LEFT JOIN staff_relationships sr ON sr.staff_id = a.id
     WHERE a.role <> 'patient' AND ($1::text IS NULL OR a.role = $1)
     GROUP BY a.id
     ORDER BY a.status, a.name`,
    [role]
  );
  return result.rows;
}

async function findStaffById(id) {
  const rows = await db.query(`SELECT id, email, role, name, status FROM accounts WHERE id = $1 AND role <> 'patient'`, [id]);
  return rows.rows[0] || null;
}

// Reassign a staff member: role, specialty, and who they work under, in one
// transaction (sprint log #366-367). linkedProviderIds replaces their
// staff_relationships rows where they are the PA/Nurse. If the role changes,
// links that no longer make sense (e.g. as the supervising side) are removed.
async function updateAssignment(id, { role, specialty, linkedProviderIds }) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const before = await client.query(`SELECT role FROM accounts WHERE id = $1 AND role <> 'patient' FOR UPDATE`, [id]);
    if (!before.rows[0]) { await client.query('ROLLBACK'); return null; }
    const roleChanged = before.rows[0].role !== role;
    await client.query('UPDATE accounts SET role = $2, specialty = $3 WHERE id = $1', [id, role, specialty]);
    if (roleChanged) {
      await client.query('DELETE FROM staff_relationships WHERE staff_id = $1 OR physician_id = $1', [id]);
    }
    if (linkedProviderIds) {
      await client.query('DELETE FROM staff_relationships WHERE staff_id = $1', [id]);
      for (const pid of linkedProviderIds) {
        await client.query('INSERT INTO staff_relationships (physician_id, staff_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [pid, id]);
      }
    }
    await client.query('COMMIT');
    return { roleChanged };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Active accounts with one of `roles`, by id. Used to validate link targets.
async function findActiveWithRoles(ids, roles) {
  if (!ids.length) return [];
  const result = await db.query(
    `SELECT id, role FROM accounts WHERE id = ANY($1::int[]) AND role = ANY($2::text[]) AND status = 'active'`,
    [ids, roles]
  );
  return result.rows;
}

async function countUpcomingAsProvider(id) {
  const result = await db.query(
    `SELECT count(*)::int AS n FROM appointments WHERE provider_id = $1 AND status = 'booked' AND start_at > now()`, [id]
  );
  return result.rows[0].n;
}

// Front desk patient lookup (sprint log #487-490): name, phone, or email.
// Only what the front desk needs to identify the caller.
async function searchPatients(q, limit = 20) {
  const digits = q.replace(/\D/g, '');
  const result = await db.query(
    `SELECT id, name, email, phone, to_char(date_of_birth, 'YYYY-MM-DD') AS date_of_birth, status
     FROM accounts
     WHERE role = 'patient'
       AND (name ILIKE '%' || $1 || '%' OR email ILIKE '%' || $1 || '%'
            OR (length($2) >= 3 AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $2 || '%'))
     ORDER BY name
     LIMIT $3`,
    [q.replace(/[\\%_]/g, (c) => '\\' + c), digits, limit]
  );
  return result.rows;
}

async function findPatientById(id) {
  const result = await db.query(
    `SELECT id, name, email, phone, to_char(date_of_birth, 'YYYY-MM-DD') AS date_of_birth, status
     FROM accounts WHERE id = $1 AND role = 'patient'`,
    [id]
  );
  return result.rows[0] || null;
}

// Patient's own reminder email preference.
async function setReminderEmails(id, enabled) {
  const result = await db.query(
    `UPDATE accounts SET reminder_emails = $2 WHERE id = $1 RETURNING reminder_emails`,
    [id, enabled]
  );
  return result.rows[0] || null;
}

module.exports = {
  STAFF_ROLES, setReminderEmails, findByEmail, findById, create, updateProfile, setStatus, listByRole,
  findStaffById, updateAssignment, findActiveWithRoles, countUpcomingAsProvider, searchPatients, findPatientById,
};
