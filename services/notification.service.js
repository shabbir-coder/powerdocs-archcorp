const notificationModel = require('../models/notification.model');
const pushService = require('./push.service');
const { emitToPersons } = require('../realtime/notification.socket');

const PUSH_TITLES = {
  review: 'Review requested',
  followup: 'Follow-up requested',
  decision: 'Decision posted',
  message: 'New message',
  // Site review workflow hand-overs (services/workflow.service.js)
  submitted: 'New submission',
  assign: 'Engineers needed',
  reviewed: 'Ready for DC',
  returned: 'Sent back for review',
  approval: 'Approval requested',
  revise: 'Revision requested',
  resubmitted: 'Re-submitted',
  sent: 'Document issued to you',
  accepted: 'Accepted by contractor',
  status: 'Status update',
  // Contractor callback (withdraw a wrongly submitted document)
  callback: 'Callback request',
  client: 'Client response', // a client answered on a document share link
  transfer: 'File sent to you', // Send files (services/transfer.service.js)
};

function plainText(text) {
  return String(text || '').replace(/<[^>]*>/g, '').trim();
}

// Live (Socket.IO `notification:new`) + FCM push for an already-saved
// notification. Resolves with the per-device push results; never rejects.
async function deliver(notification) {
  // Admins see every notification in GET /notifications, so they get it live too.
  emitToPersons(notification.to, 'notification:new', notification, { includeAdmins: true });
  try {
    return await pushService.sendToPersons(notification.to, {
      title: PUSH_TITLES[notification.kind] || 'DCC notification',
      body: plainText(notification.text),
      data: {
        type: 'notification',
        notificationId: notification.id,
        kind: notification.kind,
        projectId: notification.project,
        docId: notification.docId,
      },
    });
  } catch (err) {
    console.error('FCM push failed:', err.message);
    return [{ success: false, error: { code: err.code || 'push/failed', message: err.message } }];
  }
}

// Single entry point for creating a notification: saves it, then fans it out
// live and as an FCM push. Delivery is best-effort and never fails the request
// that created the notification - clients recover anything they missed from
// GET /notifications.
async function create(pool, n) {
  const notification = await notificationModel.insert(pool, n);
  deliver(notification);
  return notification;
}

module.exports = { create, deliver, PUSH_TITLES };
