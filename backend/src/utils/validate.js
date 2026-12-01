const PHONE_RE = /^\+?[0-9\s().-]{10,15}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const phoneProblem = (phone) => (PHONE_RE.test(phone) ? null : 'Enter a valid phone number');

// Password rules (sprint log #370): 8+ characters with an uppercase letter,
// a number, and a symbol. Used for sign-up and password reset.
function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'Password must be at least 8 characters';
  if (pw.length > 128) return 'Password must be 128 characters or fewer';
  if (!/[A-Z]/.test(pw)) return 'Password must include an uppercase letter';
  if (!/[0-9]/.test(pw)) return 'Password must include a number';
  if (!/[^A-Za-z0-9]/.test(pw)) return 'Password must include a symbol, like ! or #';
  return null;
}

function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// "HH:MM", 24-hour.
const isValidTime = (value) => typeof value === 'string' && TIME_RE.test(value);
const isValidEmail = (value) => typeof value === 'string' && EMAIL_RE.test(value) && value.length <= 254;

// Route/body ids must be positive integers; anything else is null.
const parseId = (raw) => (/^\d{1,9}$/.test(String(raw)) && Number(raw) > 0 ? Number(raw) : null);

module.exports = { phoneProblem, passwordProblem, isValidDate, isValidTime, isValidEmail, parseId };
