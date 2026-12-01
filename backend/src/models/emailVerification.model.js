const db = require('../config/db');

// Patient sign-up email verification (sprint log #289). Tokens are stored
// hashed, work once, and expire (see auth.controller).

async function create(accountId, tokenHash, expiresAt) {
  await db.query(
    'INSERT INTO email_verification_tokens (account_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [accountId, tokenHash, expiresAt]
  );
}

// Uses the token and marks the account verified in one statement.
// Returns true if the token was valid.
async function consume(tokenHash) {
  const result = await db.query(
    `WITH used AS (
       UPDATE email_verification_tokens SET used_at = now()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING account_id
     )
     UPDATE accounts a SET email_verified_at = COALESCE(a.email_verified_at, now())
     FROM used WHERE a.id = used.account_id
     RETURNING a.id`,
    [tokenHash]
  );
  return result.rowCount > 0;
}

module.exports = { create, consume };
