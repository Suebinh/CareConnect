const express = require('express');
const router = express.Router();
const controller = require('../controllers/appointments.controller');
const { requireAuth } = require('../middleware/auth');
const { requireRole } = require('../middleware/requireRole');

// Search open slots by physician/date/specialty: sprint log tasks 304-308
router.get('/options', requireAuth, controller.getOptions);
router.get('/search', requireAuth, controller.searchOpenSlots);

// Patient's own upcoming appointments: sprint log tasks 327-330
router.get('/mine', requireAuth, requireRole('patient'), controller.getMyAppointments);

// Book: sprint log tasks 310-314, 477-481 (Receptionist on patient's behalf)
router.post('/', requireAuth, controller.bookAppointment);

// Reschedule / cancel: sprint log tasks 321-324, 341-345, 482-486, 505-508
router.get('/:id/slots', requireAuth, controller.rescheduleOptions);
router.put('/:id/reschedule', requireAuth, controller.rescheduleAppointment);
router.put('/:id/cancel', requireAuth, controller.cancelAppointment);

// Front-desk check-in when the patient arrives (Receptionist only)
router.put('/:id/check-in', requireAuth, requireRole('receptionist'), controller.checkIn);
router.delete('/:id/check-in', requireAuth, requireRole('receptionist'), controller.undoCheckIn);

// Status (completed/no-show/cancelled): sprint log tasks 94-97, 436-439
router.put('/:id/status', requireAuth, controller.updateStatus);

// Sign-off for PA-led visits: sprint log tasks 274-277, 441-444
router.put('/:id/sign-off', requireAuth, controller.signOff);

// Visit notes: sprint log tasks 214-218. Patients can never reach these (#217-218).
const CARE_TEAM = ['physician', 'physician_assistant', 'nurse'];
router.post('/:id/notes', requireAuth, requireRole(...CARE_TEAM), controller.addVisitNote);
router.get('/:id/notes', requireAuth, requireRole(...CARE_TEAM), controller.getVisitNotes);

module.exports = router;
