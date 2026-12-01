const appointmentModel = require('../models/appointment.model');
const visitNoteModel = require('../models/visitNote.model');
const waitlistService = require('../services/waitlist.service');
const bookingService = require('../services/booking.service');
const { generateSlots } = require('../services/slotGenerator.service');
const { todayInClinic } = require('../config/clinic');
const { isValidDate } = require('../utils/validate');

const MAX_SEARCH_DAYS = 31;
const RESCHEDULE_DAYS = 14;
const MAX_NOTE_LENGTH = 2000;
const CARE_ROLES = ['physician', 'physician_assistant', 'nurse'];
const NOT_FOUND = { error: 'Appointment not found' }; // generic on purpose: never says whose it is
const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const optionalId = (v) => (v === undefined || v === null || v === '' ? undefined : parseId(String(v)));

// Route ids must be positive integers; anything else is treated as not found.
const parseId = (raw) => (/^\d{1,9}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null);

// Providers, appointment types, specialties for the booking form.
// GET /api/appointments/options
async function getOptions(req, res, next) {
  try {
    res.json(await appointmentModel.findOptions());
  } catch (err) { next(err); }
}

// Open slots, filtered by provider / specialty / dates (sprint log #305, #307).
// GET /api/appointments/search?appointmentTypeId=1&from=YYYY-MM-DD&to=YYYY-MM-DD&providerId=&specialty=
// Returns open times only, never who holds the taken ones (HIPAA).
async function searchOpenSlots(req, res, next) {
  try {
    const q = req.query;
    const appointmentTypeId = parseId(String(q.appointmentTypeId || ''));
    if (!appointmentTypeId) return res.status(400).json({ error: 'Pick an appointment type' });

    const providerId = optionalId(q.providerId);
    if (providerId === null) return res.status(400).json({ error: 'Pick a provider from the list' });

    const specialty = q.specialty ? String(q.specialty).slice(0, 100) : null;

    const today = todayInClinic();
    let from = q.from || today;
    if (!isValidDate(from)) return res.status(400).json({ error: 'from must be YYYY-MM-DD' });
    if (from < today) from = today;
    const to = q.to || addDays(from, 6);
    if (!isValidDate(to)) return res.status(400).json({ error: 'to must be YYYY-MM-DD' });
    if (to < from) return res.status(400).json({ error: 'to must be on or after from' });
    if (addDays(from, MAX_SEARCH_DAYS - 1) < to) {
      return res.status(400).json({ error: `Search up to ${MAX_SEARCH_DAYS} days at a time` });
    }

    const slots = await generateSlots({ appointmentTypeId, from, to, providerId: providerId || null, specialty });
    res.json({ from, to, slots });
  } catch (err) { next(err); }
}

// Patient's own upcoming appointments (sprint log #327-330, #332).
// GET /api/appointments/mine — scoped strictly to req.user.id, never a URL
// param, so a patient can only ever see their own (CLAUDE.md HIPAA constraint).
async function getMyAppointments(req, res, next) {
  try {
    const appointments = await appointmentModel.findByPatient(req.user.id);
    res.json({ appointments });
  } catch (err) { next(err); }
}

// Book a slot (sprint log #311-313, #478-480).
// POST /api/appointments  { providerId, appointmentTypeId, startAt (ISO) [, patientId for Receptionist] }
// Patients always book for themselves (patient id from the session, never the body).
async function bookAppointment(req, res, next) {
  try {
    const { role, id: userId } = req.user;
    if (role !== 'patient' && role !== 'receptionist') {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const body = req.body || {};
    const providerId = optionalId(body.providerId);
    const appointmentTypeId = optionalId(body.appointmentTypeId);
    const startAt = new Date(body.startAt);
    if (!providerId) return res.status(400).json({ error: 'Pick a provider from the list' });
    if (!appointmentTypeId) return res.status(400).json({ error: 'Pick an appointment type' });
    if (typeof body.startAt !== 'string' || Number.isNaN(startAt.getTime())) {
      return res.status(400).json({ error: 'Pick a time' });
    }

    let patientId = userId;
    if (role === 'receptionist') {
      patientId = optionalId(body.patientId);
      if (!patientId) return res.status(400).json({ error: 'patientId is required' });
    }

    const booked = await bookingService.bookSlot({
      patientId, providerId, appointmentTypeId, startAt, bookedBy: role,
    });
    res.status(201).json({ appointment: booked });
  } catch (err) { next(err); }
}

// Open times to move an appointment to: same provider, same visit type, next
// RESCHEDULE_DAYS days (sprint log #322, #484). Patients: own appointments only.
// GET /api/appointments/:id/slots
async function rescheduleOptions(req, res, next) {
  try {
    const { role, id: userId } = req.user;
    if (role !== 'patient' && role !== 'receptionist') return res.status(403).json({ error: 'Not authorized' });
    const id = parseId(req.params.id);
    const appt = id && await appointmentModel.findReschedulable(id, role === 'patient' ? userId : null);
    if (!appt) return res.status(404).json({ error: 'Appointment not found or can no longer be changed' });
    const from = todayInClinic();
    const slots = await generateSlots({
      appointmentTypeId: appt.appointment_type_id, providerId: appt.provider_id, from, to: addDays(from, RESCHEDULE_DAYS - 1),
    });
    res.json({ slots: slots.map((s) => ({ start_at: s.start_at, date: s.date, start_time: s.start_time, end_time: s.end_time })) });
  } catch (err) { next(err); }
}

// Move an appointment and free the original slot (sprint log #323, #485).
// PUT /api/appointments/:id/reschedule  { startAt (ISO) }
async function rescheduleAppointment(req, res, next) {
  try {
    const { role, id: userId } = req.user;
    if (role !== 'patient' && role !== 'receptionist') return res.status(403).json({ error: 'Not authorized' });
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Appointment not found or can no longer be changed' });
    const startAt = new Date((req.body || {}).startAt);
    if (typeof (req.body || {}).startAt !== 'string' || Number.isNaN(startAt.getTime())) {
      return res.status(400).json({ error: 'Pick a new time' });
    }
    const { booked, replaced } = await bookingService.rescheduleAppointment({
      appointmentId: id, startAt, actor: { role, id: userId },
    });
    waitlistService.notifyForFreedSlot(replaced); // the old time is open again
    res.json({ appointment: booked, replacedAppointmentId: replaced.id });
  } catch (err) { next(err); }
}

// Cancel (sprint log #342, #344, #507-508). Patients can cancel only their
// own future appointments; Receptionists can cancel any future one (phone
// cancellations). Cancelled rows are excluded from no-show math (#343)
// because status is 'cancelled', not 'no_show'. The freed slot then goes
// to the waitlist (fire-and-forget: email trouble never blocks the cancel).
// PUT /api/appointments/:id/cancel
async function cancelAppointment(req, res, next) {
  try {
    const { role, id: userId } = req.user;
    if (role !== 'patient' && role !== 'receptionist') {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const id = parseId(req.params.id);
    const cancelled = id && await appointmentModel.cancel(id, { patientId: role === 'patient' ? userId : null });
    if (!cancelled) {
      // Same message whether it doesn't exist, isn't theirs, or already passed (no PHI leak).
      return res.status(404).json({ error: 'Appointment not found or can no longer be cancelled' });
    }
    waitlistService.notifyForFreedSlot(cancelled);
    res.json({ id: cancelled.id, status: 'cancelled' });
  } catch (err) { next(err); }
}

// Receptionist check-in: patient arrived at the front desk.
// PUT /api/appointments/:id/check-in   (Receptionist only, see routes)
async function checkIn(req, res, next) {
  try {
    const id = parseId(req.params.id);
    const row = id && await appointmentModel.checkIn(id, req.user.id);
    if (!row) {
      return res.status(409).json({ error: "Can't check in: the appointment isn't today, is already checked in, or is no longer booked" });
    }
    res.json({ id: row.id, checked_in_time: row.checked_in_time });
  } catch (err) { next(err); }
}

// Undo a check-in made by mistake.
// DELETE /api/appointments/:id/check-in   (Receptionist only)
async function undoCheckIn(req, res, next) {
  try {
    const id = parseId(req.params.id);
    const row = id && await appointmentModel.undoCheckIn(id);
    if (!row) return res.status(409).json({ error: 'This appointment is not checked in' });
    res.json({ id: row.id, checked_in_time: null });
  } catch (err) { next(err); }
}

// Completed / no-show / cancelled (sprint log #92-97, #436-439).
// Any care-team member (the provider, a supervising Physician, a supporting
// Nurse) can set it. Rules:
//  - completed / no_show: only once the visit has started; can be corrected
//    between the two; a checked-in patient can't be a no-show.
//  - cancelled: only a booked visit that hasn't started. The slot goes to the waitlist.
// Cancelled visits stay out of no-show math (#343, #97) because status is 'cancelled'.
// PUT /api/appointments/:id/status  { status }
const SETTABLE = ['completed', 'no_show', 'cancelled'];
async function updateStatus(req, res, next) {
  try {
    if (!CARE_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized' });
    const status = (req.body || {}).status;
    if (!SETTABLE.includes(status)) return res.status(400).json({ error: 'status must be completed, no_show, or cancelled' });
    const id = parseId(req.params.id);
    const appt = id && await appointmentModel.findForCareTeam(id, req.user.id);
    if (!appt) return res.status(404).json(NOT_FOUND);

    if (appt.status === status) return res.json({ id: appt.id, status });
    if (appt.status === 'cancelled') return res.status(409).json({ error: 'This appointment was cancelled and can’t be changed' });
    if (status === 'cancelled') {
      if (appt.status !== 'booked' || appt.has_started) {
        return res.status(409).json({ error: 'Only upcoming booked appointments can be cancelled' });
      }
    } else {
      if (!appt.has_started) return res.status(409).json({ error: 'You can mark this once the appointment time has started' });
      if (status === 'no_show' && appt.checked_in_at) {
        return res.status(409).json({ error: 'The patient was checked in, so this can’t be a no-show' });
      }
    }

    const updated = await appointmentModel.updateStatus(id, { fromStatus: appt.status, toStatus: status });
    if (!updated) return res.status(409).json({ error: 'Someone else just changed this appointment. Refresh and try again.' });
    if (status === 'cancelled') waitlistService.notifyForFreedSlot(updated);
    res.json({ id: updated.id, status: updated.status });
  } catch (err) { next(err); }
}

// Supervising Physician signs off a completed PA-led visit (sprint log #273-277, #440-444).
// PUT /api/appointments/:id/sign-off
async function signOff(req, res, next) {
  try {
    if (req.user.role !== 'physician') return res.status(403).json({ error: 'Only a supervising Physician can sign off' });
    const id = parseId(req.params.id);
    const appt = id && await appointmentModel.findForCareTeam(id, req.user.id);
    if (!appt) return res.status(404).json(NOT_FOUND);
    if (!appt.requires_sign_off) return res.status(409).json({ error: 'This visit doesn’t need a sign-off' });
    if (appt.signed_off_at) return res.status(409).json({ error: 'This visit is already signed off' });
    if (appt.status !== 'completed') return res.status(409).json({ error: 'Mark the visit completed before signing off' });

    const signed = await appointmentModel.signOff(id, req.user.id);
    if (!signed) return res.status(403).json({ error: 'Only the PA’s supervising Physician can sign off' });
    res.json({ id: signed.id, signed_off_at: signed.signed_off_at });
  } catch (err) { next(err); }
}

// Visit notes (sprint log #213-218). Care-team staff only; patients are
// blocked at the route and never see notes.
// POST /api/appointments/:id/notes  { note }
async function addVisitNote(req, res, next) {
  try {
    if (!CARE_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized' });
    const note = String((req.body || {}).note || '').trim();
    if (!note) return res.status(400).json({ error: 'Write a note first' });
    if (note.length > MAX_NOTE_LENGTH) return res.status(400).json({ error: `Notes can be up to ${MAX_NOTE_LENGTH} characters` });
    const id = parseId(req.params.id);
    const appt = id && await appointmentModel.findForCareTeam(id, req.user.id);
    if (!appt) return res.status(404).json(NOT_FOUND);
    if (appt.status === 'cancelled') return res.status(409).json({ error: 'Notes can’t be added to a cancelled appointment' });
    res.status(201).json({ note: await visitNoteModel.add(id, { authorId: req.user.id, note }) });
  } catch (err) { next(err); }
}

// GET /api/appointments/:id/notes
async function getVisitNotes(req, res, next) {
  try {
    if (!CARE_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized' });
    const id = parseId(req.params.id);
    const appt = id && await appointmentModel.findForCareTeam(id, req.user.id);
    if (!appt) return res.status(404).json(NOT_FOUND);
    res.json({ notes: await visitNoteModel.findByAppointment(id) });
  } catch (err) { next(err); }
}

module.exports = {
  getOptions,
  searchOpenSlots,
  getMyAppointments,
  bookAppointment,
  rescheduleOptions,
  rescheduleAppointment,
  cancelAppointment,
  checkIn,
  undoCheckIn,
  updateStatus,
  signOff,
  addVisitNote,
  getVisitNotes,
};
