const scheduleModel = require('../models/schedule.model');
const appointmentModel = require('../models/appointment.model');
const { todayInClinic } = require('../config/clinic');
const { isValidDate, parseId } = require('../utils/validate');

// One provider's appointments for one day (sprint log #88, #428).
// Allowed: the provider themselves, their linked care team, and the front desk.
// GET /api/schedules/daily/:providerId?date=YYYY-MM-DD (defaults to today)
async function getDailySchedule(req, res, next) {
  try {
    const providerId = parseId(req.params.providerId);
    if (!providerId) return res.status(404).json({ error: 'Not found' });
    const { role, id: userId } = req.user;
    const allowed = role === 'receptionist'
      || (['physician', 'physician_assistant', 'nurse'].includes(role) && await appointmentModel.isOnCareTeamOf(providerId, userId));
    if (!allowed) return res.status(403).json({ error: 'Not authorized' });

    const date = req.query.date || todayInClinic();
    if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    const appointments = await appointmentModel.findByProviderAndDate(providerId, date);
    res.json({ date, providerId, appointments });
  } catch (err) { next(err); }
}

// Live alerts for new and cancelled bookings (sprint log #431-434). The page
// polls this. First call (no `since`) just returns the current position.
// GET /api/schedules/changes?since=<event id>
async function getChanges(req, res, next) {
  try {
    if (!['physician', 'physician_assistant', 'nurse'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const raw = req.query.since;
    if (raw === undefined || raw === '') return res.json({ latest: await scheduleModel.latestEventId(), changes: [] });
    if (!/^\d{1,15}$/.test(String(raw))) return res.status(400).json({ error: 'since must be an event id' });
    const changes = await scheduleModel.findChangesSince(req.user.id, Number(raw));
    const latest = changes.length ? Number(changes[changes.length - 1].id) : Number(raw);
    res.json({ latest, changes });
  } catch (err) { next(err); }
}

// Nurse -> Physicians/PAs they support (#207, #209, #211).
// Physician -> PAs/Nurses they supervise (#105). `providers` lists those staff.
// GET /api/schedules/supervised?date=YYYY-MM-DD (defaults to today)
async function getSupervisedSchedule(req, res, next) {
  try {
    if (!scheduleModel.SUPPORTED_ROLES.includes(req.user.role)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const date = req.query.date || todayInClinic();
    if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });

    const { providers, appointments } =
      await scheduleModel.findRelatedSchedule(req.user.role, req.user.id, date);
    res.json({ date, providers, appointments });
  } catch (err) { next(err); }
}

// Receptionist clinic-wide view for one day, with check-in state
// (sprint log #473-474, #493). GET /api/schedules/clinic?date=YYYY-MM-DD
async function getClinicSchedule(req, res, next) {
  try {
    const date = req.query.date || todayInClinic();
    if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    const appointments = await scheduleModel.findClinicSchedule(date);
    res.json({ date, today: todayInClinic(), appointments });
  } catch (err) { next(err); }
}

module.exports = { getDailySchedule, getChanges, getSupervisedSchedule, getClinicSchedule };
