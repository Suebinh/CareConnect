const express = require('express');
const router = express.Router();
const controller = require('../controllers/patients.controller');

// Receptionist only (enforced in routes/index.js).
// Patient lookup: sprint log #487-490. Quick-add on a phone booking: #509-512.
router.get('/', controller.search);
router.post('/', controller.create);
router.get('/:id', controller.getOne);

module.exports = router;
