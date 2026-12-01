const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const accountModel = require('../models/account.model');
const sessionModel = require('../models/session.model');
const passwordResetModel = require('../models/passwordReset.model');
const emailVerificationModel = require('../models/emailVerification.model');
const { siteUrl } = require('../services/emailTemplate');
const emailService = require('../services/email.service');
const { ROLES } = require('../config/roles');
const { parseDurationMs } = require('../utils/duration');
const { passwordProblem, phoneProblem, isValidDate } = require('../utils/validate');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const BCRYPT_ROUNDS = 10;
const RESET_TOKEN_MINUTES = 60;
const VERIFY_TOKEN_HOURS = 24;

// Email verification (sprint log #289). Enforced at login only when emails can
// actually arrive (SMTP configured), so a deploy without email never locks
// new patients out. REQUIRE_EMAIL_VERIFICATION=true|false overrides that.
const verificationRequired = () => (process.env.REQUIRE_EMAIL_VERIFICATION
  ? process.env.REQUIRE_EMAIL_VERIFICATION === 'true'
  : Boolean(process.env.SMTP_HOST));

async function sendVerification(account) {
  const token = crypto.randomBytes(32).toString('hex');
  await emailVerificationModel.create(account.id, sha256(token), new Date(Date.now() + VERIFY_TOKEN_HOURS * 3_600_000));
  try {
    await emailService.sendEmailVerification(account.email, `${siteUrl()}/pages/verify-email.html?token=${token}`);
  } catch (e) {
    console.error('Verification email failed to send');
  }
}
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Public patient sign-up (sprint log #286-288, #290).
// Patients only: staff accounts are created by a Process Manager (#366), so a
// stranger can never sign themselves up as a physician or admin.
async function register(req, res, next) {
  try {
    const body = req.body || {};
    if (body.role !== undefined && body.role !== 'patient') {
      return res.status(403).json({ error: 'Sign-up is for patients only. Staff accounts are created by the clinic.' });
    }
    const email = String(body.email || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    const phone = body.phone ? String(body.phone).trim() : '';
    const dateOfBirth = String(body.dateOfBirth || '');
    const password = body.password;

    if (!name) return res.status(400).json({ error: 'Enter your full name' });
    if (name.length > 100) return res.status(400).json({ error: 'Name is too long' });
    if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'Enter a valid email address' });
    if (!isValidDate(dateOfBirth)) return res.status(400).json({ error: 'Enter your date of birth' });
    const today = new Date().toISOString().slice(0, 10);
    if (dateOfBirth > today || dateOfBirth < '1900-01-01') return res.status(400).json({ error: 'Enter a real date of birth' });
    if (phone && phoneProblem(phone)) return res.status(400).json({ error: phoneProblem(phone) });
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });

    const duplicate = () => res.status(409).json({ error: 'That email is already registered. Log in, or reset your password if you forgot it.' });
    if (await accountModel.findByEmail(email)) return duplicate();

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    let account;
    try {
      account = await accountModel.create({ email, passwordHash, role: 'patient', name, phone, dateOfBirth });
    } catch (e) {
      if (e.code === '23505') return duplicate(); // two sign-ups with the same email at once
      throw e;
    }
    await sendVerification(account);
    res.status(201).json({
      account: { id: account.id, email: account.email, role: account.role, name: account.name },
      verificationRequired: verificationRequired(),
    });
  } catch (err) {
    next(err);
  }
}

// Sprint log #283, #199, #404, #465. (Brandon's code, unchanged.)
async function login(req, res, next) {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }

    const invalidCredentials = () => res.status(401).json({ error: 'Invalid email or password' });

    const account = await accountModel.findByEmail(email);
    if (!account || account.status !== 'active') {
      return invalidCredentials();
    }

    const passwordMatches = await bcrypt.compare(password, account.password_hash);
    if (!passwordMatches) {
      return invalidCredentials();
    }
    // Only said after a correct password, so it doesn't reveal which emails exist.
    if (account.role === 'patient' && !account.email_verified_at && verificationRequired()) {
      return res.status(403).json({
        error: 'Please confirm your email first. Check your inbox for the link, or send a new one.',
        code: 'email_unverified',
      });
    }

    const expiresIn = process.env.JWT_EXPIRES_IN || '1h';
    const expiresAt = new Date(Date.now() + parseDurationMs(expiresIn));
    const sessionId = await sessionModel.create(account.id, expiresAt);

    const token = jwt.sign(
      { sub: account.id, role: account.role, jti: sessionId },
      process.env.JWT_SECRET,
      { expiresIn }
    );

    res.json({
      token,
      account: { id: account.id, email: account.email, role: account.role, name: account.name },
    });
  } catch (err) {
    next(err);
  }
}

// Sprint log #110, #221, #392, #447, #503. (Brandon's code, unchanged.)
async function logout(req, res, next) {
  try {
    await sessionModel.revoke(req.user.sessionId);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// Sprint log #62, #203, #408, #469.
async function forgotPassword(req, res, next) {
  try {
    const email = String((req.body || {}).email || '').trim();
    if (!email) return res.status(400).json({ error: 'email is required' });

    const account = await accountModel.findByEmail(email);
    if (account && account.status === 'active') {
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + RESET_TOKEN_MINUTES * 60 * 1000);
      await passwordResetModel.create(account.id, sha256(token), expiresAt);

      // Local dev: the backend serves the site itself on port 4000 (see app.js).
      const base = (process.env.FRONTEND_URL || 'http://localhost:4000').replace(/\/$/, '');
      try {
        await emailService.sendPasswordReset(account.email, `${base}/pages/reset-password.html?token=${token}`);
      } catch (e) {
        console.error('Password reset email failed to send');
      }
    }
    // Same answer whether or not the email exists, so emails can't be guessed.
    res.json({ message: 'If that email is registered, a reset link has been sent.' });
  } catch (err) {
    next(err);
  }
}

// Sprint log #63, #204, #409, #470. Body: { token, password }
async function resetPassword(req, res, next) {
  try {
    const { token, password } = req.body || {};
    if (!token || !password) {
      return res.status(400).json({ error: 'token and password are required' });
    }
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const ok = await passwordResetModel.consumeAndSetPassword(sha256(String(token)), passwordHash);
    if (!ok) return res.status(400).json({ error: 'This reset link is invalid or has expired' });

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// POST /api/auth/verify-email  { token }
async function verifyEmail(req, res, next) {
  try {
    const token = String((req.body || {}).token || '');
    if (!/^[a-f0-9]{64}$/.test(token) || !(await emailVerificationModel.consume(sha256(token)))) {
      return res.status(400).json({ error: 'This confirmation link is invalid or has expired' });
    }
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// POST /api/auth/resend-verification  { email }
// Same answer whether or not the email exists or is already confirmed.
async function resendVerification(req, res, next) {
  try {
    const email = String((req.body || {}).email || '').trim();
    if (!email) return res.status(400).json({ error: 'email is required' });
    const account = await accountModel.findByEmail(email);
    if (account && account.role === 'patient' && account.status === 'active' && !account.email_verified_at) {
      await sendVerification(account);
    }
    res.json({ message: 'If that account still needs confirming, we sent a new link.' });
  } catch (err) {
    next(err);
  }
}

module.exports = { register, login, logout, forgotPassword, resetPassword, verifyEmail, resendVerification };
