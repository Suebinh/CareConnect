const express = require('express');
const router = express.Router();
const controller = require('../controllers/auth.controller');
const { requireAuth } = require('../middleware/auth');

// Sprint log tasks 280-284, 61-64, 452-459, 195-200, 460-466
router.post('/register', controller.register);
router.post('/login', controller.login);
router.post('/logout', requireAuth, controller.logout);
router.post('/forgot-password', controller.forgotPassword);
router.post('/reset-password', controller.resetPassword);
// Patient sign-up email verification: sprint log #289
router.post('/verify-email', controller.verifyEmail);
router.post('/resend-verification', controller.resendVerification);

module.exports = router;
