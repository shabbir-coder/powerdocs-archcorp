const express = require('express');
const { viewShare, shareFile, respondShare } = require('../controllers/share.controller');

// No sign-in: a client opens a document through its share link.
const router = express.Router();

router.get('/public/shares/:token', viewShare);
router.get('/public/shares/:token/file', shareFile);
router.post('/public/shares/:token/response', respondShare);

module.exports = router;
