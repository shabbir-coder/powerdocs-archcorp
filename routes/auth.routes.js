const express = require('express');
const { requireAuth } = require('../middleware/auth');
const {
  login, loginStaff, loginContractor, loginDev, devOptions, loginMicrosoft, refresh, me, mySignature, saveMySignature, authLink, exchangeAuthLinkCode,
} = require('../controllers/auth.controller');

const router = express.Router();
router.post('/auth/login', login);
router.post('/auth/login/staff', loginStaff);
router.post('/auth/login/contractor', loginContractor);
router.get('/auth/auth-link', authLink);
router.post('/auth/auth-link/exchange', exchangeAuthLinkCode);
router.post('/auth/login/dev', loginDev);
router.get('/auth/dev-options', devOptions);
router.post('/auth/login/microsoft', loginMicrosoft);
router.post('/auth/refresh', refresh);
router.get('/auth/me', requireAuth, me);
router.get('/auth/me/signature', requireAuth, mySignature);
router.put('/auth/me/signature', requireAuth, saveMySignature);

module.exports = router;
