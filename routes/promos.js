const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { getCollection, getDoc, addDoc, setDoc, deleteDoc } = require('../middleware/db');
const { authMiddleware } = require('../middleware/auth');

const promoValidateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many promo attempts. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Seed default promos
const seedPromos = async () => {
  const existing = await getCollection('promos');
  if (existing.length > 0) return;
  const sample = [
    { id: 'promo_1', code: 'DNSAVE10', discountPercent: 10, status: 'active', createdAt: new Date().toISOString() },
    { id: 'promo_2', code: 'WELCOME20', discountPercent: 20, status: 'active', createdAt: new Date().toISOString() },
    { id: 'promo_3', code: 'FIRST15', discountPercent: 15, status: 'active', createdAt: new Date().toISOString() },
  ];
  for (const p of sample) {
    await addDoc('promos', p, p.id);
  }
};
setTimeout(seedPromos, 1000);

// GET all promos (Admin)
router.get('/', authMiddleware, async (req, res) => {
  try {
    res.json(await getCollection('promos'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST validate promo (Public, rate-limited)
router.post('/validate', promoValidateLimiter, async (req, res) => {
  try {
    const rawCode = req.body?.code;
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase().slice(0, 30) : '';
    if (!code) return res.status(400).json({ error: 'Code is required' });
    
    const promos = await getCollection('promos');
    const promo = promos.find(p => p.code && p.code.toUpperCase() === code && p.status === 'active');
    
    if (!promo) return res.status(404).json({ error: 'Invalid or expired promo code' });
    
    res.json({ valid: true, discountPercent: promo.discountPercent, code: promo.code });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create promo (Admin)
router.post('/', authMiddleware, async (req, res) => {
  try {
    const promos = await getCollection('promos');
    const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase().slice(0, 30) : '';
    const pct = Number(req.body?.discountPercent);
    const status = req.body?.status === 'inactive' ? 'inactive' : 'active';

    if (!code || !/^[A-Z0-9_-]{2,30}$/.test(code)) {
      return res.status(400).json({ error: 'Promo code must be 2-30 alphanumeric characters' });
    }
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      return res.status(400).json({ error: 'Discount percent must be between 1 and 100' });
    }
    
    if (promos.some(p => p.code && p.code.toUpperCase() === code)) {
      return res.status(400).json({ error: 'Promo code already exists' });
    }
    
    const newPromo = {
      code,
      discountPercent: pct,
      status,
      createdAt: new Date().toISOString()
    };
    
    const id = `promo_${Date.now()}`;
    const saved = await addDoc('promos', newPromo, id);
    res.status(201).json(saved);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update promo (Admin)
router.put('/:id', authMiddleware, async (req, res) => {
  try {
    const existing = await getDoc('promos', req.params.id);
    if (!existing) return res.status(404).json({ error: 'Promo code not found' });

    const nextCode = typeof req.body?.code === 'string'
      ? req.body.code.trim().toUpperCase().slice(0, 30)
      : existing.code;
    const nextPct = req.body?.discountPercent !== undefined
      ? Number(req.body.discountPercent)
      : Number(existing.discountPercent);
    const nextStatus = req.body?.status === 'active' || req.body?.status === 'inactive'
      ? req.body.status
      : existing.status;

    if (!nextCode || !/^[A-Z0-9_-]{2,30}$/.test(nextCode)) {
      return res.status(400).json({ error: 'Promo code must be 2-30 alphanumeric characters' });
    }
    if (!Number.isFinite(nextPct) || nextPct <= 0 || nextPct > 100) {
      return res.status(400).json({ error: 'Discount percent must be between 1 and 100' });
    }

    const updated = await setDoc('promos', req.params.id, {
      ...existing,
      code: nextCode,
      discountPercent: nextPct,
      status: nextStatus,
      updatedAt: new Date().toISOString()
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE promo (Admin)
router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    await deleteDoc('promos', req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
