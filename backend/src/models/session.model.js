const db = require('../config/db');

// Inactivity limit (sprint log #295): a session nobody has used for this long
// stops working even if its JWT hasn't expired yet.
const IDLE_MINUTES = Math.max(1, Number(process.env.SESSION_IDLE_MINUTES) || 30);

async function create(accountId, expiresAt) {
  const result = await db.query(
    'INSERT INTO sessions (account_id, expires_at) VALUES ($1, $2) RETURNING id',
    [accountId, expiresAt]
  );
  return result.rows[0].id;
}

// Active = not revoked, not past its expiry, and used within IDLE_MINUTES.
// Marks it used in the same statement, so each request keeps it alive.
async function touchActive(sessionId) {
  const result = await db.query(
    `UPDATE sessions SET last_seen_at = now()
     WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()
       AND last_seen_at > now() - make_interval(mins => $2)
     RETURNING id, account_id`,
    [sessionId, IDLE_MINUTES]
  );
  return result.rows[0] || null;
}

async function revoke(sessionId) {
  await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [sessionId]);
}

// Signs an account out everywhere (deactivated, or role changed).
async function revokeAllForAccount(accountId) {
  await db.query('UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL', [accountId]);
}

module.exports = { IDLE_MINUTES, create, touchActive, revoke, revokeAllForAccount };
