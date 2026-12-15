const router = require('express').Router();
const { getDoc, setDoc, getCollection } = require('../middleware/db');
const { authMiddleware } = require('../middleware/auth');
const { getCache, setCache, deleteCache } = require('../utils/cache');
const { isSafeHttpUrl } = require('../utils/validators');
const isSafeUrlOrPath = (val) => isSafeHttpUrl(val, { allowRelative: true });

const defaultHeroSlides = [
  {
    id: 1,
    image: 'https://res.cloudinary.com/p0cbzhw6/image/upload/v1795858894/dnshoppy_hero/caozyn2vonf5kvp8tjta.webp',
    mobileImage: 'https://res.cloudinary.com/p0cbzhw6/image/upload/v1795858894/dnshoppy_hero/koj9dhptur0r6vf1dutj.webp',
    eyebrow: '✨ Royal Kolhapuri Touch',
    title: 'Shine With Elegance',
    subtitle: 'Celebrate special moments in royal Maharashtrian style with our exclusive jewellery and attire.',
    cta: 'View Jewellery',
    link: '/category/jewellery',
    align: 'left'
  },
  {
    id: 2,
    image: 'https://res.cloudinary.com/p0cbzhw6/image/upload/v1795858894/dnshoppy_hero/gtzfizt9vaxpu1z4vxq1.webp',
    mobileImage: 'https://res.cloudinary.com/p0cbzhw6/image/upload/v1795858894/dnshoppy_hero/rbncnhu6jdivk2wxxg7q.webp',
    eyebrow: '💎 Premium Jewellery & Sarees',
    title: 'Timeless Celebrations',
    subtitle: '100% authentic anti-tarnish jewellery, designer nauvari and silk sarees made for you.',
    cta: 'Shop Now',
    link: '/products',
    align: 'left'
  },
  {
    id: 3,
    image: 'https://res.cloudinary.com/p0cbzhw6/image/upload/v1795858894/dnshoppy_hero/nycopiy6p0zbtoogtqoi.webp',
    mobileImage: 'https://res.cloudinary.com/p0cbzhw6/image/upload/v1795858894/dnshoppy_hero/pqf3ikw8brhfwxlksaha.webp',
    eyebrow: '👑 Direct Store Collection 2026',
    title: 'Grace & Heritage',
    subtitle: "Sangrul, Kolhapur's most trusted destination for handcrafted bridal sarees and festive fashion.",
    cta: 'Explore Sarees',
    link: '/category/saree',
    align: 'left'
  }
];

// GET hero settings (public)
router.get('/hero', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    const cached = await getCache('settings_hero');
    if (cached && Array.isArray(cached) && cached.length > 0) return res.json(cached);

    const heroSettings = await getDoc('settings', 'hero');
    let slides = heroSettings && Array.isArray(heroSettings.slides) && heroSettings.slides.length >= 3
      ? heroSettings.slides
      : defaultHeroSlides;
      
    // Guarantee non-empty titles and valid images
    slides = slides.map((s, idx) => {
      const def = defaultHeroSlides[idx % defaultHeroSlides.length];
      const hasBadImage = !s.image || s.image.includes('qddgcjs6pvajdbvunrqm');
      return {
        ...def,
        ...s,
        image: hasBadImage ? def.image : s.image,
        mobileImage: s.mobileImage || def.mobileImage,
        title: s.title || def.title,
        eyebrow: s.eyebrow || def.eyebrow,
        subtitle: s.subtitle || def.subtitle,
        cta: s.cta || def.cta,
        link: s.link || def.link,
      };
    });

    await setCache('settings_hero', slides, 300);
    res.json(slides);
  } catch (err) {
    console.error("Error fetching hero settings:", err);
    res.json(defaultHeroSlides);
  }
});

// POST update hero settings (admin only)
router.post('/hero', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    
    const { slides } = req.body;
    if (!Array.isArray(slides) || slides.length === 0 || slides.length > 20) {
      return res.status(400).json({ error: 'Slides must be a non-empty array (max 20)' });
    }

    const sanitizedSlides = [];
    for (let i = 0; i < slides.length; i++) {
      const s = slides[i] || {};
      if (!isSafeUrlOrPath(s.image) || !isSafeUrlOrPath(s.mobileImage) || !isSafeUrlOrPath(s.link)) {
        return res.status(400).json({ error: `Invalid URL in hero slide #${i + 1}` });
      }
      sanitizedSlides.push({
        id: s.id ?? i + 1,
        image: typeof s.image === 'string' ? s.image.trim() : '',
        mobileImage: typeof s.mobileImage === 'string' ? s.mobileImage.trim() : '',
        eyebrow: typeof s.eyebrow === 'string' ? s.eyebrow.slice(0, 120) : '',
        title: typeof s.title === 'string' ? s.title.slice(0, 160) : '',
        subtitle: typeof s.subtitle === 'string' ? s.subtitle.slice(0, 400) : '',
        cta: typeof s.cta === 'string' ? s.cta.slice(0, 60) : '',
        link: typeof s.link === 'string' ? s.link.trim().slice(0, 300) : '/products',
        align: s.align === 'center' || s.align === 'right' ? s.align : 'left'
      });
    }

    await setDoc('settings', 'hero', { slides: sanitizedSlides });
    await deleteCache('settings_hero');
    res.json({ success: true, message: 'Hero settings updated successfully' });
  } catch (err) {
    console.error("Error saving hero settings:", err);
    res.status(500).json({ error: 'Server error saving settings' });
  }
});

// GET lookbook settings (public)
router.get('/lookbook', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    const cached = await getCache('settings_lookbook');
    if (cached) return res.json(cached);

    const lookbookSettings = await getDoc('settings', 'lookbook');
    const data = lookbookSettings || {
      image1: 'https://images.unsplash.com/photo-1515886657613-9f3515b0c78f?w=800&q=80',
      image2: 'https://images.unsplash.com/photo-1483985988355-763728e1935b?w=800&q=80',
      image3: 'https://images.unsplash.com/photo-1529139574466-a303027c1d8b?w=800&q=80'
    };
    await setCache('settings_lookbook', data, 300);
    res.json(data);
  } catch (err) {
    console.error("Error fetching lookbook settings:", err);
    res.status(500).json({ error: 'Server error fetching settings' });
  }
});

// POST update lookbook settings (admin only)
router.post('/lookbook', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    
    const { image1, image2, image3 } = req.body;
    if (!isSafeUrlOrPath(image1) || !isSafeUrlOrPath(image2) || !isSafeUrlOrPath(image3)) {
      return res.status(400).json({ error: 'Lookbook image URLs must use https://, http://, or a relative path' });
    }

    await setDoc('settings', 'lookbook', {
      image1: typeof image1 === 'string' ? image1.trim() : '',
      image2: typeof image2 === 'string' ? image2.trim() : '',
      image3: typeof image3 === 'string' ? image3.trim() : ''
    });
    await deleteCache('settings_lookbook');
    res.json({ success: true, message: 'Lookbook settings updated successfully' });
  } catch (err) {
    console.error("Error saving lookbook settings:", err);
    res.status(500).json({ error: 'Server error saving settings' });
  }
});

// GET Razorpay status (admin only)
router.get('/razorpay', authMiddleware, async (req, res) => {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const hasSecret = Boolean((process.env.RAZORPAY_KEY_SECRET || '').trim());
  const maskedKeyId = keyId
    ? `${keyId.slice(0, 12)}${'•'.repeat(Math.max(4, keyId.length - 16))}${keyId.slice(-4)}`
    : null;
  res.json({
    keyId: maskedKeyId,
    hasSecret,
    mode: keyId.startsWith('rzp_live_') ? 'live' : (keyId.startsWith('rzp_test_') ? 'test' : 'unconfigured'),
    isConfigured: Boolean(keyId && hasSecret),
    isPermanent: false
  });
});

// POST update Razorpay settings (disabled as keys are permanently locked)
router.post('/razorpay', authMiddleware, async (req, res) => {
  return res.status(403).json({ error: 'Razorpay keys are permanently configured in the backend and cannot be modified.' });
});

// Deprecated UPI settings endpoint (kept for backward compatibility)
router.get('/upi', async (req, res) => {
  res.json({ upiId: '', businessName: 'DN Shoppy', deprecated: true });
});

// Admin-only batch Cloudinary URL migration / backup restore helper
router.post('/migrate-p0c', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const { urlMap = {}, productOverrides = {} } = req.body || {};
    const stats = { productsUpdated: 0, categoriesUpdated: 0, settingsUpdated: 0 };

    // 1. Update products
    const products = await getCollection('products');
    for (const p of products) {
      let changed = false;
      const origImgs = Array.isArray(p.images) ? p.images : (p.image ? [p.image] : []);
      let nextImgs = origImgs.map(u => {
        if (urlMap[u]) { changed = true; return urlMap[u]; }
        return u;
      });
      if (Array.isArray(productOverrides[p.id]) && productOverrides[p.id].length > 0) {
        const mappedOverride = productOverrides[p.id];
        if (JSON.stringify(nextImgs) !== JSON.stringify(mappedOverride)) {
          nextImgs = mappedOverride;
          changed = true;
        }
      }
      const patch = {};
      if (changed) {
        patch.images = nextImgs;
        if (typeof p.image === 'string') patch.image = nextImgs[0] || '';
      }
      if (changed) {
        patch.updatedAt = new Date().toISOString();
        await setDoc('products', p.id, patch);
        await deleteCache(`product_${p.id}`);
        stats.productsUpdated++;
      }
    }

    // 2. Update categories & subcategory types
    const categories = await getCollection('categories');
    for (const c of categories) {
      let changed = false;
      const updated = { ...c };
      if (updated.image && urlMap[updated.image]) {
        updated.image = urlMap[updated.image];
        changed = true;
      }
      if (Array.isArray(updated.types)) {
        updated.types = updated.types.map(t => {
          if (t && t.image && urlMap[t.image]) {
            changed = true;
            return { ...t, image: urlMap[t.image] };
          }
          return t;
        });
      }
      if (changed) {
        await setDoc('categories', c.id, updated);
        stats.categoriesUpdated++;
      }
    }

    // 3. Update hero & lookbook settings
    const heroDoc = await getDoc('settings', 'hero');
    if (heroDoc && Array.isArray(heroDoc.slides)) {
      let changed = false;
      const nextSlides = heroDoc.slides.map(s => {
        const next = { ...s };
        if (next.image && urlMap[next.image]) { next.image = urlMap[next.image]; changed = true; }
        if (next.mobileImage && urlMap[next.mobileImage]) { next.mobileImage = urlMap[next.mobileImage]; changed = true; }
        return next;
      });
      if (changed) {
        await setDoc('settings', 'hero', { slides: nextSlides });
        stats.settingsUpdated++;
      }
    }

    const lookbookDoc = await getDoc('settings', 'lookbook');
    if (lookbookDoc) {
      let changed = false;
      const nextLookbook = { ...lookbookDoc };
      for (const k of ['image1', 'image2', 'image3']) {
        if (nextLookbook[k] && urlMap[nextLookbook[k]]) {
          nextLookbook[k] = urlMap[nextLookbook[k]];
          changed = true;
        }
      }
      if (changed) {
        await setDoc('settings', 'lookbook', nextLookbook);
        stats.settingsUpdated++;
      }
    }

    await deleteCache('products');
    await deleteCache('categories');
    await deleteCache('settings_');
    res.json({ success: true, stats });
  } catch (err) {
    console.error('Migration error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
