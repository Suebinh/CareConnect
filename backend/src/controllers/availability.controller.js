const availabilityModel = require('../models/availability.model');
const appointmentModel = require('../models/appointment.model');
const { isValidDate, isValidTime, parseId } = require('../utils/validate');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MAX_RULES = 21;
const MIN_WINDOW_MINUTES = 15;
const MAX_BLOCK_DAYS = 90;
const MAX_REASON = 200;

const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const toHm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
const badRequest = (res, error) => res.status(400).json({ error });

// Who can look: the provider, their linked care team, and front-desk/admin staff.
async function canView(user, providerId) {
  if (['receptionist', 'process_manager'].includes(user.role)) return true;
  if (!['physician', 'physician_assistant', 'nurse'].includes(user.role)) return false;
  return appointmentModel.isOnCareTeamOf(providerId, user.id);
}

// Who can change it: only the provider themselves (sprint log #73, #418).
function requireSelf(req, res) {
  const providerId = parseId(req.params.providerId);
  if (!providerId) { res.status(404).json({ error: 'Not found' }); return null; }
  if (providerId !== req.user.id) { res.status(403).json({ error: 'You can only change your own availability' }); return null; }
  return providerId;
}

// Merge intervals per day: { dow: [[startMin, endMin], ...] } sorted, non-overlapping.
function mergeByDay(rules) {
  const days = {};
  for (const r of rules) {
    (days[r.day_of_week] ||= []).push([toMin(r.start_time), toMin(r.end_time)]);
  }
  for (const d of Object.keys(days)) {
    const list = days[d].sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of list) {
      const last = merged[merged.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }
    days[d] = merged;
  }
  return days;
}

// PA hours vs. supervising Physicians' hours (sprint log #421-425).
// shared: where they overlap (collaborative hours). warnings: PA hours with no supervisor on site.
function compareWithSupervisors(paRules, supervisors) {
  if (!supervisors.length) return { shared: [], warnings: [] };
  const sup = mergeByDay(supervisors.flatMap((s) => s.rules));
  const shared = [];
  const warnings = [];
  for (const r of paRules) {
    const s = toMin(r.start_time), e = toMin(r.end_time);
    let covered = 0;
    for (const [ss, se] of sup[r.day_of_week] || []) {
      const a = Math.max(s, ss), b = Math.min(e, se);
      if (a < b) { shared.push({ day_of_week: r.day_of_week, start_time: toHm(a), end_time: toHm(b) }); covered += b - a; }
    }
    if (covered < e - s) {
      warnings.push(`${DAY_NAMES[r.day_of_week]} ${r.start_time}–${r.end_time} is ${covered ? 'partly ' : ''}outside your supervising physician’s hours.`);
    }
  }
  return { shared, warnings };
}

// GET /api/availability/:providerId
// Weekly hours, upcoming blocked time, per-type lengths. For a PA, also the
// supervising Physicians' hours and the shared (overlapping) shifts.
async function getAvailability(req, res, next) {
  try {
    const providerId = parseId(req.params.providerId);
    const provider = providerId && await availabilityModel.findProvider(providerId);
    if (!provider) return res.status(404).json({ error: 'Not found' });
    if (!(await canView(req.user, providerId))) return res.status(403).json({ error: 'Not authorized' });

    const [rules, blocked, durations] = await Promise.all([
      availabilityModel.getRecurringRules(providerId),
      availabilityModel.getBlockedTime(providerId),
      availabilityModel.getAppointmentDurations(providerId),
    ]);
    const out = { provider, rules, blocked, durations };
    if (provider.role === 'physician_assistant') {
      out.supervisors = await availabilityModel.getSupervisorRules(providerId);
      Object.assign(out, compareWithSupervisors(rules, out.supervisors));
    }
    res.json(out);
  } catch (err) { next(err); }
}

// Replace weekly hours (sprint log #73-74, #416-419).
// PUT /api/availability/:providerId
// { rules: [{ dayOfWeek: 0-6, startTime: 'HH:MM', endTime: 'HH:MM', effectiveUntil?: 'YYYY-MM-DD' }] }
async function setRecurringAvailability(req, res, next) {
  try {
    const providerId = requireSelf(req, res);
    if (!providerId) return;
    const input = (req.body || {}).rules;
    if (!Array.isArray(input)) return badRequest(res, 'rules must be a list');
    if (input.length > MAX_RULES) return badRequest(res, `Up to ${MAX_RULES} time blocks per week`);

    const rules = [];
    for (const r of input) {
      const dayOfWeek = Number(r && r.dayOfWeek);
      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) return badRequest(res, 'Each block needs a day of the week');
      const day = DAY_NAMES[dayOfWeek];
      if (!isValidTime(r.startTime) || !isValidTime(r.endTime)) return badRequest(res, `${day}: times must be HH:MM`);
      if (toMin(r.endTime) - toMin(r.startTime) < MIN_WINDOW_MINUTES) {
        return badRequest(res, `${day}: the end time must be at least ${MIN_WINDOW_MINUTES} minutes after the start`);
      }
      const effectiveUntil = r.effectiveUntil || null;
      if (effectiveUntil && !isValidDate(effectiveUntil)) return badRequest(res, `${day}: the end date must be YYYY-MM-DD`);
      rules.push({ dayOfWeek, startTime: r.startTime, endTime: r.endTime, effectiveUntil });
    }
    // Overlapping blocks on the same day would generate duplicate slots.
    for (let i = 0; i < rules.length; i++) {
      for (let j = i + 1; j < rules.length; j++) {
        const a = rules[i], b = rules[j];
        if (a.dayOfWeek === b.dayOfWeek && toMin(a.startTime) < toMin(b.endTime) && toMin(b.startTime) < toMin(a.endTime)) {
          return badRequest(res, `${DAY_NAMES[a.dayOfWeek]}: two time blocks overlap`);
        }
      }
    }

    const saved = await availabilityModel.setRecurringRules(providerId, rules);
    const warnings = [];
    const outside = await availabilityModel.countBookedOutsideRules(providerId);
    if (outside) {
      warnings.push(`${outside} booked appointment${outside === 1 ? ' is' : 's are'} now outside your hours. They stay booked; ask the front desk to move them if needed.`);
    }
    const out = { rules: saved, warnings };
    if (req.user.role === 'physician_assistant') {
      out.supervisors = await availabilityModel.getSupervisorRules(providerId);
      const cmp = compareWithSupervisors(saved, out.supervisors);
      out.shared = cmp.shared;
      warnings.push(...cmp.warnings);
    }
    res.json(out);
  } catch (err) { next(err); }
}

// Block off vacations / sick days / meetings (sprint log #269-272).
// POST /api/availability/:providerId/block  { startAt (ISO), endAt (ISO), reason? }
async function blockTime(req, res, next) {
  try {
    const providerId = requireSelf(req, res);
    if (!providerId) return;
    const { startAt, endAt, reason } = req.body || {};
    const start = new Date(startAt), end = new Date(endAt);
    if (typeof startAt !== 'string' || typeof endAt !== 'string' || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      return badRequest(res, 'Pick a start and end time');
    }
    if (end <= start) return badRequest(res, 'The end must be after the start');
    if (end <= new Date()) return badRequest(res, 'That time has already passed');
    if (end - start > MAX_BLOCK_DAYS * 864e5) return badRequest(res, `Block up to ${MAX_BLOCK_DAYS} days at a time`);
    const note = reason ? String(reason).trim().slice(0, MAX_REASON) : null;

    const block = await availabilityModel.addBlockedTime(providerId, { start, end, reason: note });
    const booked = await availabilityModel.countBookedDuring(providerId, start, end);
    res.status(201).json({
      block,
      warnings: booked
        ? [`${booked} booked appointment${booked === 1 ? ' falls' : 's fall'} in this time. They stay booked; ask the front desk to move them.`]
        : [],
    });
  } catch (err) { next(err); }
}

// DELETE /api/availability/:providerId/block/:blockId
async function unblockTime(req, res, next) {
  try {
    const providerId = requireSelf(req, res);
    if (!providerId) return;
    const blockId = parseId(req.params.blockId);
    if (!blockId || !(await availabilityModel.removeBlockedTime(providerId, blockId))) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.json({ id: blockId, removed: true });
  } catch (err) { next(err); }
}

// Length per appointment type (sprint log #117-121).
// PUT /api/availability/:providerId/appointment-types
// { durations: [{ appointmentTypeId, minutes }] }   minutes: 10-240, in 5-minute steps
async function setAppointmentDurations(req, res, next) {
  try {
    const providerId = requireSelf(req, res);
    if (!providerId) return;
    const input = (req.body || {}).durations;
    if (!Array.isArray(input) || !input.length) return badRequest(res, 'durations must be a non-empty list');
    const known = await availabilityModel.appointmentTypeIds();
    const durations = [];
    const seen = new Set();
    for (const d of input) {
      const appointmentTypeId = parseId(d && d.appointmentTypeId);
      if (!appointmentTypeId || !known.has(appointmentTypeId)) return badRequest(res, 'Unknown appointment type');
      if (seen.has(appointmentTypeId)) return badRequest(res, 'Each appointment type can only appear once');
      seen.add(appointmentTypeId);
      const minutes = Number(d.minutes);
      if (!Number.isInteger(minutes) || minutes < 10 || minutes > 240 || minutes % 5) {
        return badRequest(res, 'Lengths must be 10 to 240 minutes, in 5-minute steps');
      }
      durations.push({ appointmentTypeId, minutes });
    }
    res.json({ durations: await availabilityModel.setAppointmentDurations(providerId, durations) });
  } catch (err) { next(err); }
}

module.exports = {
  getAvailability,
  setRecurringAvailability,
  blockTime,
  unblockTime,
  setAppointmentDurations,
  compareWithSupervisors, // exported for tests
};
