// Survey results are aggregated scores only — never raw per-respondent
// identifiable answers (sprint log #238: "aggregated scores only").
const reportModel = require('./report.model');

// Combine per-period rows into one row per period plus overall averages and
// a trend (latest period vs. the one before it) for each respondent group.
// Overall averages are weighted by response count, so they equal the average
// of every underlying response (sprint log #241).
function summarize(periodRows) {
  const periods = new Map();
  for (const r of periodRows) {
    const key = r.period_start;
    if (!periods.has(key)) {
      periods.set(key, { period_start: r.period_start, period_end: r.period_end,
        patient_avg: null, patient_responses: 0, staff_avg: null, staff_responses: 0 });
    }
    const p = periods.get(key);
    // Two rows for the same group and period are merged, weighted by count.
    const prevN = p[`${r.respondent_role}_responses`];
    const prevAvg = p[`${r.respondent_role}_avg`] || 0;
    const n = prevN + r.response_count;
    p[`${r.respondent_role}_avg`] = n ? (prevAvg * prevN + r.avg_score * r.response_count) / n : null;
    p[`${r.respondent_role}_responses`] = n;
  }
  const list = [...periods.values()];
  const round = (v) => (v == null ? null : Math.round(v * 100) / 100);
  list.forEach((p) => { p.patient_avg = round(p.patient_avg); p.staff_avg = round(p.staff_avg); });

  const overall = {};
  for (const group of ['patient', 'staff']) {
    const rows = list.filter((p) => p[`${group}_responses`] > 0);
    const responses = rows.reduce((s, p) => s + p[`${group}_responses`], 0);
    const weighted = rows.reduce((s, p) => s + p[`${group}_avg`] * p[`${group}_responses`], 0);
    const last = rows[rows.length - 1];
    const prev = rows[rows.length - 2];
    overall[group] = {
      avg_score: responses ? round(weighted / responses) : null,
      responses,
      latest_avg: last ? last[`${group}_avg`] : null,
      change_from_previous: last && prev ? round(last[`${group}_avg`] - prev[`${group}_avg`]) : null,
    };
  }
  return { periods: list, overall };
}

async function getAggregates({ from = null, to = null } = {}) {
  return summarize(await reportModel.surveyPeriods({ from, to }));
}

module.exports = { getAggregates, summarize };
