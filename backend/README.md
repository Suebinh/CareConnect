# CareConnect Backend

Node.js + Express API, backed by PostgreSQL. See `/CLAUDE.md` and `/docs/sprint-log.md` at the repo root for the product context this is built against.

## Setup

The whole team points at one shared Postgres instance (ask whoever set it up
for the connection string) rather than each running Postgres locally.

```
cd backend
npm install
cp .env.example .env   # paste in the shared DATABASE_URL, set JWT_SECRET, fill in SMTP_*
npm run migrate         # applies every file in src/db/migrations, in order
npm run dev
```

Health check: `GET http://localhost:4000/health`

Adding a migration later: drop a new `00N_description.sql` file into
`src/db/migrations/` and have everyone run `npm run migrate` again (it only
needs to be run once per new file, by whoever pulls it first — but it's not
guarded against re-running the same file twice against an already-migrated
DB, so don't run the whole set from scratch on a DB that already has it).

## Layout

```
src/
├── config/      # db connection, env validation
├── db/
│   ├── migrations/  # SQL schema, applied in order
│   └── seeds/        # local-dev sample data
├── middleware/  # requireAuth (JWT), requireRole (RBAC), errorHandler
├── routes/      # URL -> controller wiring, one file per resource
├── controllers/ # request/response handling, calls services/models
├── services/    # cross-cutting logic: conflict checks, slot generation,
│                # email sending, report de-identification
├── models/      # one file per table, holds the SQL
└── jobs/        # scheduled background work (reminders, survey summary)
```

## Status

Every route is implemented (no more `501` stubs). Sprint 2 added migration
`008_sprint2.sql`. Apply it once to the shared database:

```
node scripts/apply-migration.js 008_sprint2.sql
```

It adds a database rule that blocks overlapping appointments for a provider,
the session inactivity timeout, email verification tokens, and the
`schedule_events` trigger behind live booking alerts. It is safe to re-run,
and it marks every existing account as email-verified so nobody is locked out.

Demo logins (after `npm run seed:demo -- --reset`, password `CareDemo2026!`):
`demo.nurse`, `demo.data`, `demo.patient`, `demo.receptionist`,
`demo.manager` (Process Manager), `dr.patel`, `dr.okafor`, `jordan.reyes` (PA),
all `@example.com`.

New optional env vars:

| Variable | Default | What it does |
|---|---|---|
| `SESSION_IDLE_MINUTES` | `30` | Log out after this much inactivity |
| `REQUIRE_EMAIL_VERIFICATION` | on only if `SMTP_HOST` is set | Patients must confirm their email before logging in |
| `SURVEY_SUMMARY_SCHEDULER` | on | `off` disables the Monday survey summary email |
