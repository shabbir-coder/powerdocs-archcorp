const express = require('express');
const { markRead, markOneRead, list, send, registerDeviceToken, removeDeviceToken, testPush } = require('../controllers/notification.controller');

const router = express.Router();
router.get('/notifications', list);
router.post('/notifications', send);
router.post('/notifications/read', markRead);
router.post('/notifications/test-push', testPush);
router.post('/notifications/fcm-token', registerDeviceToken);
router.delete('/notifications/fcm-token', removeDeviceToken);
router.post('/notifications/:id/read', markOneRead);

module.exports = router;
