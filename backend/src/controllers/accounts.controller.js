const crypto = require('crypto');
const bcrypt = require('bcrypt');
const accountModel = require('../models/account.model');
const sessionModel = require('../models/session.model');
const passwordResetModel = require('../models/passwordReset.model');
const settingsModel = require('../models/settings.model');
const emailService = require('../services/email.service');
const { siteUrl } = require('../services/emailTemplate');
const { phoneProblem, isValidEmail, parseId } = require('../utils/validate');

const INVITE_DAYS = 7;
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
// Who a PA or Nurse can be linked to (staff_relationships.physician_id side).
const LINK_TARGETS = { physician_assistant: ['physician'], nurse: ['physician', 'physician_assistant'] };
const PROVIDER_ROLES = ['physician', 'physician_assistant', 'nurse'];

// Never send password_hash back to the browser.
const toProfile = (a) => ({
  id: a.id, email: a.email, role: a.role, name: a.name,
  phone: a.phone, specialty: a.specialty, status: a.status,
});

// Sprint log #266-267.
async function getProfile(req, res, next) {
  try {
    const account = await accountModel.findById(req.user.id);
    if (!account) return res.status(404).json({ error: 'Not found' });
    res.json({ account: toProfile(account) });
  } catch (err) { next(err); }
}

// Sprint log #266-268. Name and phone only.
async function updateProfile(req, res, next) {
  try {
    const { name, phone } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name is required' });
    if (phone && phoneProblem(String(phone))) return res.status(400).json({ error: phoneProblem(String(phone)) });

    const account = await accountModel.updateProfile(req.user.id, {
      name: String(name).trim(),
      phone: phone ? String(phone).trim() : null,
    });
    if (!account) return res.status(404).json({ error: 'Not found' });
    res.json({ account: toProfile(account) });
  } catch (err) { next(err); }
}

// ---------- Staff account management (Process Manager) ----------
// Sprint log #365-368. Patients are never listed or changed here.

const toStaff = (a) => ({
  id: a.id, email: a.email, role: a.role, name: a.name, phone: a.phone, specialty: a.specialty,
  status: a.status, linked_provider_ids: a.linked_provider_ids || [],
});

// Shared checks for create + reassign. Returns { error } or the clean values.
async function validateAssignment(body, { forId = null } = {}) {
  const role = body.role;
  if (!accountModel.STAFF_ROLES.includes(role)) return { error: 'Pick a staff role' };
  const specialty = PROVIDER_ROLES.includes(role) && body.specialty ? String(body.specialty).trim().slice(0, 100) : null;

  let linkedProviderIds = [];
  if (LINK_TARGETS[role]) {
    const raw = Array.isArray(body.linkedProviderIds) ? body.linkedProviderIds : [];
    linkedProviderIds = [...new Set(raw.map(parseId))];
    if (linkedProviderIds.some((id) => !id || id === forId)) return { error: 'Pick providers from the list' };
    const found = await accountModel.findActiveWithRoles(linkedProviderIds, LINK_TARGETS[role]);
    if (found.length !== linkedProviderIds.length) {
      return { error: role === 'physician_assistant' ? 'A PA can only be supervised by active Physicians' : 'A Nurse can only support active Physicians or PAs' };
    }
  }
  return { role, specialty, linkedProviderIds };
}

// GET /api/accounts?role=nurse
async function listStaff(req, res, next) {
  try {
    const role = req.query.role || null;
    if (role && !accountModel.STAFF_ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role' });
    const staff = await accountModel.listByRole(role);
    res.json({ staff: staff.map(toStaff), roles: accountModel.STAFF_ROLES });
  } catch (err) { next(err); }
}

// Create a staff account. They get an email link to set their own password,
// so nobody ever types or sees it for them.
// POST /api/accounts  { name, email, role, phone?, specialty?, linkedProviderIds? }
async function createStaff(req, res, next) {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = body.phone ? String(body.phone).trim() : '';
    if (!name || name.length > 100) return res.status(400).json({ error: 'Enter their full name' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    if (phone && phoneProblem(phone)) return res.status(400).json({ error: phoneProblem(phone) });
    const v = await validateAssignment(body);
    if (v.error) return res.status(400).json({ error: v.error });
    if (await accountModel.findByEmail(email)) return res.status(409).json({ error: 'An account with that email already exists' });

    // Unusable random password until they set one from the email link.
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    let account;
    try {
      account = await accountModel.create({ email, passwordHash, role: v.role, name, phone, specialty: v.specialty, emailVerified: true });
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'An account with that email already exists' });
      throw e;
    }
    if (v.linkedProviderIds.length) {
      await accountModel.updateAssignment(account.id, { role: v.role, specialty: v.specialty, linkedProviderIds: v.linkedProviderIds });
    }

    const token = crypto.randomBytes(32).toString('hex');
    await passwordResetModel.create(account.id, sha256(token), new Date(Date.now() + INVITE_DAYS * 864e5));
    let inviteSent = true;
    try {
      await emailService.sendStaffInvite(email, { name, setPasswordLink: `${siteUrl()}/pages/reset-password.html?token=${token}` });
    } catch (e) {
      inviteSent = false;
      console.error('[accounts] staff invite email failed:', e.message);
    }
    res.status(201).json({ account: toStaff({ ...account, linked_provider_ids: v.linkedProviderIds }), inviteSent });
  } catch (err) { next(err); }
}

// Deactivate / reactivate (sprint log #366-368). Deactivating signs them out
// everywhere right away; login already refuses non-active accounts.
// PUT /api/accounts/:id/status  { status: 'active' | 'deactivated' }
async function updateStaffStatus(req, res, next) {
  try {
    const id = parseId(req.params.id);
    const { status } = req.body || {};
    if (!['active', 'deactivated'].includes(status)) return res.status(400).json({ error: 'status must be active or deactivated' });
    if (id === req.user.id) return res.status(400).json({ error: 'You can’t change your own account status' });
    const account = id && await accountModel.setStatus(id, status);
    if (!account) return res.status(404).json({ error: 'Not found' });
    const warnings = [];
    if (status === 'deactivated') {
      await sessionModel.revokeAllForAccount(id);
      const upcoming = await accountModel.countUpcomingAsProvider(id);
      if (upcoming) warnings.push(`${account.name} still has ${upcoming} upcoming booked appointment${upcoming === 1 ? '' : 's'}. Ask the front desk to move them.`);
    }
    res.json({ account: toStaff(account), warnings });
  } catch (err) { next(err); }
}

// Reassign: change role, specialty, and who they work under (sprint log #366-367).
// A role change signs them out, since their login token carries the old role.
// PUT /api/accounts/:id  { role, specialty?, linkedProviderIds? }
async function reassignStaff(req, res, next) {
  try {
    const id = parseId(req.params.id);
    const current = id && await accountModel.findStaffById(id);
    if (!current) return res.status(404).json({ error: 'Not found' });
    if (id === req.user.id && (req.body || {}).role !== current.role) {
      return res.status(400).json({ error: 'You can’t change your own role' });
    }
    const v = await validateAssignment(req.body || {}, { forId: id });
    if (v.error) return res.status(400).json({ error: v.error });
    const result = await accountModel.updateAssignment(id, v);
    if (!result) return res.status(404).json({ error: 'Not found' });
    if (result.roleChanged) await sessionModel.revokeAllForAccount(id);
    const [updated] = (await accountModel.listByRole(v.role)).filter((a) => a.id === id);
    res.json({ account: toStaff(updated), signedOut: result.roleChanged });
  } catch (err) { next(err); }
}

// Patient email reminder preference. The clinic-wide switch is returned too,
// so the page can say when the clinic has reminders paused.
// GET /api/accounts/me/reminders
async function getReminderPreference(req, res, next) {
  try {
    const [account, clinic] = await Promise.all([accountModel.findById(req.user.id), settingsModel.getReminderSettings()]);
    if (!account) return res.status(404).json({ error: 'Not found' });
    res.json({ enabled: account.reminder_emails !== false, clinicEnabled: clinic.enabled, hoursBefore: clinic.hours_before });
  } catch (err) { next(err); }
}

// PUT /api/accounts/me/reminders  { enabled: boolean }
async function setReminderPreference(req, res, next) {
  try {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    const row = await accountModel.setReminderEmails(req.user.id, enabled);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ enabled: row.reminder_emails });
  } catch (err) { next(err); }
}

module.exports = {
  getProfile, updateProfile, listStaff, createStaff, updateStaffStatus, reassignStaff, getReminderPreference, setReminderPreference,
};
