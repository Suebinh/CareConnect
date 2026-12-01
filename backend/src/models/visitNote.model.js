const db = require('../config/db');

// Visit notes tied to one appointment (sprint log #214-218). Never exposed to
// the Patient role: the routes gate them to care-team staff only.

async function add(appointmentId, { authorId, note }) {
  const result = await db.query(
    `WITH inserted AS (
       INSERT INTO visit_notes (appointment_id, author_id, note) VALUES ($1, $2, $3)
       RETURNING id, appointment_id, author_id, note, created_at
     )
     SELECT i.id, i.note, i.created_at, au.name AS author_name, au.role AS author_role
     FROM inserted i JOIN accounts au ON au.id = i.author_id`,
    [appointmentId, authorId, note]
  );
  return result.rows[0];
}

async function findByAppointment(appointmentId) {
  const result = await db.query(
    `SELECT n.id, n.note, n.created_at, au.name AS author_name, au.role AS author_role
     FROM visit_notes n JOIN accounts au ON au.id = n.author_id
     WHERE n.appointment_id = $1
     ORDER BY n.created_at, n.id`,
    [appointmentId]
  );
  return result.rows;
}

module.exports = { add, findByAppointment };
