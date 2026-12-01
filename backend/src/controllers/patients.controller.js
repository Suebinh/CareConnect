// Front-desk patient tools (Receptionist only, enforced in routes/index.js).
// Sprint log #487-490 (look up a caller), #509-512 (add a new patient during
// a phone booking). Scheduling details only, never visit notes.
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const db = require('../config/db');
const accountModel = require('../models/account.model');
const { CLINIC_TZ } = require('../config/clinic');
const { phoneProblem, isValidDate, isValidEmail, parseId } = require('../utils/validate');

// GET /api/patients?q=  (name, email, or phone; 2+ characters)
async function search(req, res, next) {
  try {
    const q = String(req.query.q || '').trim().slice(0, 100);
    if (q.length < 2) return res.status(400).json({ error: 'Type at least 2 characters' });
    res.json({ patients: await accountModel.searchPatients(q) });
  } catch (err) { next(err); }
}

// GET /api/patients/:id  -> patient + upcoming and past appointments (#489)
async function getOne(req, res, next) {
  try {
    const id = parseId(req.params.id);
    const patient = id && await accountModel.findPatientById(id);
    if (!patient) return res.status(404).json({ error: 'Not found' });
    const { rows } = await db.query(
      `SELECT a.id,
              to_char(a.start_at AT TIME ZONE '${CLINIC_TZ}', 'YYYY-MM-DD') AS date,
              to_char(a.start_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS start_time,
              to_char(a.end_at AT TIME ZONE '${CLINIC_TZ}', 'HH24:MI') AS end_time,
              a.status, a.booked_by, a.start_at > now() AS is_future,
              a.provider_id, a.appointment_type_id,
              t.name AS appointment_type, prov.name AS provider_name
       FROM appointments a
       JOIN appointment_types t ON t.id = a.appointment_type_id
       JOIN accounts prov ON prov.id = a.provider_id
       WHERE a.patient_id = $1
       ORDER BY a.start_at DESC
       LIMIT 100`,
      [id]
    );
    const upcoming = rows.filter((a) => a.is_future && a.status === 'booked').reverse(); // soonest first
    const past = rows.filter((a) => !(a.is_future && a.status === 'booked'));
    res.json({ patient, upcoming, past });
  } catch (err) { next(err); }
}

// Quick-add during a phone booking (#510-512). The account gets an unusable
// random password; the patient can set one later with "Forgot password".
// Reminders are on by default, so their visits join the reminder queue.
// POST /api/patients  { name, email, phone, dateOfBirth }
async function create(req, res, next) {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const dateOfBirth = String(body.dateOfBirth || '');
    if (!name || name.length > 100) return res.status(400).json({ error: 'Enter the patient’s full name' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email so they get reminders' });
    if (!phone || phoneProblem(phone)) return res.status(400).json({ error: 'Enter a valid phone number' });
    const today = new Date().toISOString().slice(0, 10);
    if (!isValidDate(dateOfBirth) || dateOfBirth > today || dateOfBirth < '1900-01-01') {
      return res.status(400).json({ error: 'Enter their date of birth' });
    }
    const duplicate = () => res.status(409).json({ error: 'That email is already registered. Search for the patient instead.' });
    if (await accountModel.findByEmail(email)) return duplicate();
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    let account;
    try {
      account = await accountModel.create({ email, passwordHash, role: 'patient', name, phone, dateOfBirth, emailVerified: true });
    } catch (e) {
      if (e.code === '23505') return duplicate();
      throw e;
    }
    res.status(201).json({ patient: { id: account.id, name: account.name, email: account.email, phone: account.phone, date_of_birth: dateOfBirth } });
  } catch (err) { next(err); }
}

module.exports = { search, getOne, create };
