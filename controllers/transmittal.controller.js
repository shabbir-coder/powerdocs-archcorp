const { getPool } = require('../config/db');
const transmittalModel = require('../models/transmittal.model');
const transmittalService = require('../services/transmittal.service');
const { withPagination } = require('../utils/listQuery');

async function create(req, res, next) {
  try {
    const pool = await getPool();
    const { id: projectId } = req.params;
    const { purpose, to, docs, remarks, mailType } = req.body;
    if (!purpose || !Array.isArray(to) || !to.length || !Array.isArray(docs) || !docs.length) {
      return res.status(400).json({ error: 'purpose, to and docs are required' });
    }
    const result = await transmittalService.issue(pool, {
      projectId, sender: req.user, purpose, to, docs, remarks, mailType,
    });
    if (!result) return res.status(404).json({ error: 'Project not found' });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
}

async function list(req, res, next) {
  try {
    const pool = await getPool();
    const { items, pagination } = await transmittalModel.list(pool, req.query);
    res.json(withPagination({ transmittals: items }, pagination));
  } catch (err) {
    next(err);
  }
}

module.exports = { create, list };
