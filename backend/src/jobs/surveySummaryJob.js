// Weekly job: compile last week's survey results and email the summary to
// every active Process Manager (sprint log #387-390).
//
// Runs once per week: the scheduler checks every hour and sends on Monday
// (clinic time) if this week's summary hasn't gone out yet. Each run is logged
// in job_runs (counts only), which is also how "already sent" is decided, so a
// restart never sends it twice. SURVEY_SUMMARY_SCHEDULER=off disables the timer.

const db = require('../config/db');
const surveyResultModel = require('../models/surveyResult.model');
const reportModel = require('../models/report.model');
const settingsModel = require('../models/settings.model');
const emailService = require('../services/email.service');
const { todayInClinic, CLINIC_TZ } = require('../config/clinic');

const JOB_NAME = 'survey-summary';
const CHECK_EVERY_MS = 60 * 60 * 1000;
const SEND_ON_DOW = 1; // Monday

const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = (ymd) => new Date(ymd + 'T12:00:00Z').getUTCDay();
const fmt = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// Last full Monday-Sunday week before `today` (clinic date).
function lastWeek(today = todayInClinic()) {
  const daysSinceMonday = (dow(today) + 6) % 7;
  const thisMonday = addDays(today, -daysSinceMonday);
  return { from: addDays(thisMonday, -7), to: addDays(thisMonday, -1), thisMonday };
}

async function processManagerEmails() {
  const { rows } = await db.query(`SELECT email FROM accounts WHERE role = 'process_manager' AND status = 'active'`);
  return rows.map((r) => r.email);
}

// Compiles and emails the summary. Returns what was sent (counts only).
async function runWeeklySurveySummary({ today = todayInClinic() } = {}) {
  const startedAt = new Date();
  const { from, to } = lastWeek(today);
  try {
    // Last week, plus the week before it for the change. Raw per-period rows
    // (aggregates only), filtered by the week each period ends in.
    const all = await reportModel.surveyPeriods({ from: addDays(from, -7), to });
    const inWeek = (a, b) => all.filter((p) => p.period_end >= a && p.period_end <= b);
    const week = surveyResultModel.summarize(inWeek(from, to)).overall;
    const prior = surveyResultModel.summarize(inWeek(addDays(from, -7), addDays(to, -7))).overall;

    const row = (label, group) => ({
      label,
      avg_score: week[group].avg_score || 0,
      responses: week[group].responses,
      change: week[group].responses && prior[group].responses
        ? Math.round((week[group].avg_score - prior[group].avg_score) * 100) / 100 : null,
    });
    const rows = [row('Patients', 'patient'), row('Staff', 'staff')];
    const periodLabel = `${fmt(from)} – ${fmt(to)}`;

    const recipients = await processManagerEmails();
    const results = await Promise.allSettled(recipients.map((to) => emailService.sendSurveySummary(to, { periodLabel, rows })));
    const sent = results.filter((r) => r.status === 'fulfilled').length;
    const failed = results.length - sent;
    const status = failed === 0 ? 'ok' : sent ? 'partial' : 'failed';
    await settingsModel.logJobRun({ jobName: JOB_NAME, startedAt, status, sent, failed });
    console.log(`[survey-summary] ${status}: ${periodLabel}, sent ${sent}, failed ${failed}`);
    return { status, period: { from, to }, recipients: recipients.length, sent, failed, rows };
  } catch (err) {
    console.error('[survey-summary] run failed:', err.message);
    await settingsModel.logJobRun({ jobName: JOB_NAME, startedAt, status: 'failed', error: 'Run failed, see server log' }).catch(() => {});
    return { status: 'failed', period: { from, to } };
  }
}

// True if a successful (or partial) run already happened since this Monday.
async function alreadySentThisWeek(today = todayInClinic()) {
  const { thisMonday } = lastWeek(today);
  const { rows } = await db.query(
    `SELECT 1 FROM job_runs WHERE job_name = $1 AND status IN ('ok', 'partial')
       AND started_at >= (($2::date)::timestamp AT TIME ZONE '${CLINIC_TZ}') LIMIT 1`,
    [JOB_NAME, thisMonday]
  );
  return rows.length > 0;
}

async function tick() {
  const today = todayInClinic();
  if (dow(today) !== SEND_ON_DOW) return null;
  if (await alreadySentThisWeek(today)) return null;
  return runWeeklySurveySummary({ today });
}

function startSurveySummaryScheduler() {
  if (process.env.SURVEY_SUMMARY_SCHEDULER === 'off') return null;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (e) { console.error('[survey-summary]', e.message); }
    running = false;
  };
  const timer = setInterval(run, CHECK_EVERY_MS);
  timer.unref();
  setTimeout(run, 30_000).unref();
  return timer;
}

module.exports = { runWeeklySurveySummary, startSurveySummaryScheduler, lastWeek, JOB_NAME };
