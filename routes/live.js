const express = require('express');
const router = express.Router();
const db = require('../middleware/db');
const { authMiddleware } = require('../middleware/auth');

// Default live state
const DEFAULT_LIVE_STATE = {
  isLive: false,
  instaUrl: 'https://instagram.com/dn.shoppy.sangrul/live',
  productIds: [],
  message: 'Special Live Sale is ON! Shop these exclusive items before they sell out.',
  liveStartTime: '',
  updatedAt: new Date().toISOString()
};

// GET /api/live - Get current live status
router.get('/', async (req, res) => {
  try {
    let liveState = await db.getDoc('settings', 'live');
    if (!liveState) {
      liveState = DEFAULT_LIVE_STATE;
    }
    res.json(liveState);
  } catch (err) {
    console.error("Live API Error:", err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch live status' });
  }
});

// POST /api/live - Update live status (Admin only)
router.post('/', authMiddleware, async (req, res) => {
  try {
    const { isLive, instaUrl, productIds, message, liveStartTime } = req.body;
    const rawUrl = typeof instaUrl === 'string' ? instaUrl.trim() : '';
    let safeInstaUrl = DEFAULT_LIVE_STATE.instaUrl;
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          return res.status(400).json({ status: 'error', message: 'Instagram Live URL must start with https:// or http://' });
        }
        safeInstaUrl = parsed.href;
      } catch {
        return res.status(400).json({ status: 'error', message: 'Invalid Instagram Live URL' });
      }
    }

    const newState = {
      isLive: Boolean(isLive),
      instaUrl: safeInstaUrl,
      productIds: Array.isArray(productIds) ? productIds.slice(0, 100).map(id => String(id).slice(0, 80)) : [],
      message: typeof message === 'string' && message.trim() ? message.trim().slice(0, 500) : DEFAULT_LIVE_STATE.message,
      liveStartTime: typeof liveStartTime === 'string' ? liveStartTime.slice(0, 60) : '',
      updatedAt: new Date().toISOString()
    };
    
    await db.setDoc('settings', 'live', newState);
    res.json({ status: 'success', data: newState });
  } catch (err) {
    console.error("Live API Error:", err);
    res.status(500).json({ status: 'error', message: 'Failed to update live status' });
  }
});

module.exports = router;
