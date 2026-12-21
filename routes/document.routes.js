const express = require('express');
const { upload } = require('../middleware/upload');
const {
  list, listHistory, createDocument, addComment, addReply, toggleThread, review, resubmit, workflowAction,
  setMode, addMemberReview, listMarkups, saveMarkups, notifyTeam, followUp, sendEmailLog, proxyFile,
  createUploadSession, uploadStatus, removeDocument, replaceFile, zipEntries, listFiles,
} = require('../controllers/document.controller');
const { getShare, createShare, revokeShare } = require('../controllers/share.controller');

const router = express.Router();

router.get('/markups', listMarkups);
router.get('/history', listHistory);
router.get('/documents', list);
router.post('/documents/uploads', createUploadSession);
router.post('/documents/uploads/status', uploadStatus);
router.post('/documents', upload.single('file'), createDocument);
router.get('/documents/:id/files', listFiles);
router.get('/documents/:id/file', proxyFile);
router.get('/documents/:id/file/entries', zipEntries);
router.post('/documents/:id/file', upload.single('file'), replaceFile);
// Admin, or a DC / reviewer on the document or its project (checked in the handler).
router.delete('/documents/:id', removeDocument);
router.post('/documents/:id/comments', addComment);
router.post('/documents/:id/replies', addReply);
router.post('/documents/:id/thread/:seqIndex/toggle', toggleThread);
router.post('/documents/:id/review', review);
router.post('/documents/:id/resubmit', upload.single('file'), resubmit);
router.post('/documents/:id/workflow', workflowAction);
router.post('/documents/:id/mode', setMode);
router.post('/documents/:id/member-review', addMemberReview);
router.put('/documents/:id/markups', saveMarkups);
router.post('/documents/:id/notify', notifyTeam);
router.post('/documents/:id/follow-up', followUp);
router.post('/documents/:id/email-log', sendEmailLog);
// Client share link (staff who can see the document).
router.get('/documents/:id/share', getShare);
router.post('/documents/:id/share', createShare);
router.delete('/documents/:id/share', revokeShare);

module.exports = router;
