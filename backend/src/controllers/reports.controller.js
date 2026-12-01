const reportModel = require('../models/report.model');
const surveyResultModel = require('../models/surveyResult.model');
const deidentifyService = require('../services/deidentify.service');
const exportService = require('../services/export.service');
const { todayInClinic } = require('../config/clinic');
const { isValidDate, parseId } = require('../utils/validate');

const GROUP_BY = ['physician', 'day', 'type'];
const MAX_WEEKS = 104;
const DEFAULT_WEEKS = 12;
const MAX_PAGE_SIZE = 200;
const MAX_EXPORT_ROWS = 10000;

// All of these must read from the de-identified view, never the raw patient tables
// (sprint log #228-230, CLAUDE.md HIPAA constraint).

const httpError = (status, message) => Object.assign(new Error(message), { status });
const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 864e5);

// Optional from/to pair. Throws 400 on bad input.
function dateRange(q, { required = false, defaultDays = null } = {}) {
  let { from, to } = q;
  if (!from && !to && defaultDays) {
    to = todayInClinic();
    from = addDays(to, -(defaultDays - 1));
  }
  if (!from && !to && !required) return { from: null, to: null };
  if (!isValidDate(from) || !isValidDate(to)) throw httpError(400, 'from and to must both be valid YYYY-MM-DD dates');
  if (to < from) throw httpError(400, 'The start date is after the end date');
  return { from, to };
}

// ---------- each report, shared by the JSON endpoints and export ----------

async function weeklyReport(q) {
  const basis = q.basis === 'visit' ? 'visit' : 'booked';
  const { from, to } = dateRange(q, { required: true, defaultDays: DEFAULT_WEEKS * 7 });
  if (daysBetween(from, to) > MAX_WEEKS * 7) throw httpError(400, `Pick a range of ${MAX_WEEKS} weeks or less`);
  const weeks = await reportModel.appointmentsPerWeek({ from, to, basis });
  return { basis, from, to, weeks };
}

async function noShowReport(q) {
  const groupBy = q.groupBy || 'physician';
  if (!GROUP_BY.includes(groupBy)) throw httpError(400, 'groupBy must be physician, day, or type');
  const { from, to } = dateRange(q);
  const rows = await reportModel.noShowRate({ groupBy, from, to });
  return { groupBy, results: await deidentifyService.stripIdentifiers(rows) };
}

function rawFilters(q) {
  const { from, to } = dateRange(q);
  const filters = { from, to };
  if (q.status) {
    if (!['booked', 'completed', 'no_show', 'cancelled'].includes(q.status)) throw httpError(400, 'Unknown status');
    filters.status = q.status;
  }
  if (q.bookedBy) {
    if (!['patient', 'receptionist'].includes(q.bookedBy)) throw httpError(400, 'bookedBy must be patient or receptionist');
    filters.bookedBy = q.bookedBy;
  }
  if (q.appointmentType) filters.appointmentType = String(q.appointmentType).slice(0, 100);
  if (q.providerId) {
    filters.providerId = parseId(q.providerId);
    if (!filters.providerId) throw httpError(400, 'Unknown provider');
  }
  return filters;
}

async function surveyReport(q) {
  const { from, to } = dateRange(q);
  return { from, to, ...(await surveyResultModel.getAggregates({ from, to })) };
}

// ---------- JSON endpoints ----------

const handle = (fn) => async (req, res, next) => {
  try { res.json(await fn(req.query)); } catch (err) { next(err); }
};

// GET /api/reports/appointments-per-week?from=&to=&basis=booked|visit  (sprint log #253-256)
const appointmentsPerWeek = handle(weeklyReport);

// GET /api/reports/no-show-rate?groupBy=physician|day|type&from=YYYY-MM-DD&to=YYYY-MM-DD
// Sprint log #248-249. Cancelled appointments are excluded.
const noShowRate = handle(noShowReport);

// GET /api/reports/raw-data?from&to&status&appointmentType&providerId&bookedBy&page&pageSize
// Sprint log #242-246. Paginated, de-identified.
const rawAppointmentData = handle(async (q) => {
  const filters = rawFilters(q);
  const page = Math.max(1, parseId(q.page || 1) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, parseId(q.pageSize || 50) || 50);
  const { rows, total } = await reportModel.rawAppointments(filters, { limit: pageSize, offset: (page - 1) * pageSize });
  return { page, pageSize, total, pages: Math.max(1, Math.ceil(total / pageSize)), rows: await deidentifyService.stripIdentifiers(rows) };
});

// GET /api/reports/raw-data/options — choices for the raw-data filters.
const rawDataOptions = handle(() => reportModel.rawFilterOptions());

// GET /api/reports/survey-results?from&to  (sprint log #237-241)
const surveyResults = handle(surveyReport);

// ---------- Export (sprint log #232-236) ----------

const STATUS_LABEL = { booked: 'Upcoming', completed: 'Completed', no_show: 'No-show', cancelled: 'Cancelled' };
const fmtDate = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

const EXPORTS = {
  'appointments-per-week': async (q) => {
    const r = await weeklyReport(q);
    return {
      title: 'Appointments per week',
      subtitle: `${fmtDate(r.from)} to ${fmtDate(r.to)}, by ${r.basis === 'visit' ? 'visit date' : 'booking date'}`,
      columns: [
        { key: 'week_start', label: 'Week of', width: 1.3 }, { key: 'total', label: 'Total' },
        { key: 'completed', label: 'Completed' }, { key: 'no_show', label: 'No-show' },
        { key: 'cancelled', label: 'Cancelled' }, { key: 'upcoming', label: 'Upcoming' },
      ],
      rows: r.weeks,
      chart: { title: 'Appointments per week', bars: r.weeks.map((w) => ({ label: w.week_start.slice(5), value: w.total })) },
    };
  },
  'no-show-rate': async (q) => {
    const r = await noShowReport(q);
    const label = { physician: 'Provider', day: 'Day of week', type: 'Appointment type' }[r.groupBy];
    return {
      title: `No-show rate by ${label.toLowerCase()}`,
      subtitle: q.from && q.to ? `${fmtDate(q.from)} to ${fmtDate(q.to)}` : 'All dates',
      columns: [
        { key: 'label', label, width: 2 }, { key: 'no_shows', label: 'No-shows' },
        { key: 'total_appointments', label: 'Visits counted' }, { key: 'no_show_rate_pct', label: 'No-show rate %' },
      ],
      rows: r.results,
      chart: { title: 'No-show rate (%)', bars: r.results.map((x) => ({ label: String(x.label).slice(0, 10), value: x.no_show_rate_pct })) },
    };
  },
  'raw-data': async (q) => {
    const filters = rawFilters(q);
    const { rows, total } = await reportModel.rawAppointments(filters, { limit: MAX_EXPORT_ROWS, offset: 0 });
    return {
      title: 'Appointment data',
      subtitle: `${filters.from ? `${fmtDate(filters.from)} to ${fmtDate(filters.to)}` : 'All dates'}. ${total > MAX_EXPORT_ROWS ? `First ${MAX_EXPORT_ROWS} of ${total} rows.` : `${total} rows.`}`,
      columns: [
        { key: 'visit_date', label: 'Visit date', width: 1.2 }, { key: 'start_time', label: 'Time', width: 0.7 },
        { key: 'duration_minutes', label: 'Minutes', width: 0.7 }, { key: 'appointment_type', label: 'Type', width: 1.3 },
        { key: 'provider_name', label: 'Provider', width: 1.6 }, { key: 'provider_specialty', label: 'Specialty', width: 1.3 },
        { key: 'status', label: 'Status', width: 1 }, { key: 'booked_by', label: 'Booked by', width: 1 },
        { key: 'requires_sign_off', label: 'PA sign-off', width: 0.8 }, { key: 'booked_on', label: 'Booked on', width: 1.1 },
      ],
      rows: rows.map((x) => ({ ...x, status: STATUS_LABEL[x.status] || x.status })),
    };
  },
  'survey-results': async (q) => {
    const r = await surveyReport(q);
    return {
      title: 'Satisfaction survey results',
      subtitle: `Average score out of 5. Patient overall ${r.overall.patient.avg_score ?? 'n/a'} (${r.overall.patient.responses} responses), staff overall ${r.overall.staff.avg_score ?? 'n/a'} (${r.overall.staff.responses} responses).`,
      columns: [
        { key: 'period_start', label: 'From', width: 1.2 }, { key: 'period_end', label: 'To', width: 1.2 },
        { key: 'patient_avg', label: 'Patient avg' }, { key: 'patient_responses', label: 'Patient responses' },
        { key: 'staff_avg', label: 'Staff avg' }, { key: 'staff_responses', label: 'Staff responses' },
      ],
      rows: r.periods,
      chart: { title: 'Patient average score by period', bars: r.periods.map((p) => ({ label: p.period_start.slice(5), value: p.patient_avg || 0 })) },
    };
  },
};

// GET /api/reports/export?report=appointments-per-week|no-show-rate|raw-data|survey-results&format=csv|pdf&<that report's filters>
async function exportReport(req, res, next) {
  try {
    const { report, format = 'csv' } = req.query;
    if (!EXPORTS[report]) return res.status(400).json({ error: `report must be one of: ${Object.keys(EXPORTS).join(', ')}` });
    if (!['csv', 'pdf'].includes(format)) return res.status(400).json({ error: 'format must be csv or pdf' });
    const spec = await EXPORTS[report](req.query);
    const file = format === 'csv' ? await exportService.toCsv(spec) : await exportService.toPdf(spec);
    const name = `careconnect-${report}-${todayInClinic()}.${format}`;
    res.set({
      'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/pdf',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
    });
    res.send(file);
  } catch (err) { next(err); }
}

module.exports = { appointmentsPerWeek, noShowRate, rawAppointmentData, rawDataOptions, surveyResults, exportReport };
