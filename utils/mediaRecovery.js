const fs = require('fs');
const path = require('path');

let recoveryData = { urlMap: {}, productOverrides: {} };
try {
  const mapPath = path.join(__dirname, 'mediaRecoveryMap.json');
  if (fs.existsSync(mapPath)) {
    recoveryData = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  }
} catch (err) {
  console.warn('[MediaRecovery] Could not load recovery map:', err.message);
}

const urlMap = recoveryData.urlMap || {};
const productOverrides = recoveryData.productOverrides || {};

function recoverMediaUrl(url) {
  if (!url || typeof url !== 'string') return url;
  return urlMap[url] || url;
}

function recoverProductMedia(product) {
  if (!product || typeof product !== 'object') return product;

  const overrideUrls = productOverrides[product.id];
  const origImages = Array.isArray(product.images)
    ? product.images
    : (product.image ? [product.image] : []);

  const hasDeadP0c = origImages.some(
    (u) => typeof u === 'string' && u.includes('p0cbzhw6') && !urlMap[u]
  );

  if (Array.isArray(overrideUrls) && overrideUrls.length > 0 && (hasDeadP0c || origImages.length === 0)) {
    return {
      ...product,
      images: overrideUrls,
      ...(typeof product.image === 'string' ? { image: overrideUrls[0] } : {})
    };
  }

  let changed = false;
  const nextImages = origImages.map((u) => {
    const mapped = recoverMediaUrl(u);
    if (mapped !== u) changed = true;
    return mapped;
  });

  const nextSingleImage = typeof product.image === 'string' ? recoverMediaUrl(product.image) : product.image;
  if (nextSingleImage !== product.image) changed = true;

  if (!changed) return product;
  return {
    ...product,
    images: nextImages,
    ...(typeof product.image === 'string' ? { image: nextSingleImage } : {})
  };
}

function recoverCategoryMedia(cat) {
  if (!cat || typeof cat !== 'object') return cat;

  let changed = false;
  const nextImage = typeof cat.image === 'string' ? recoverMediaUrl(cat.image) : cat.image;
  if (nextImage !== cat.image) changed = true;

  let nextTypes = cat.types;
  if (Array.isArray(cat.types)) {
    nextTypes = cat.types.map((t) => {
      if (!t || typeof t !== 'object') return t;
      const mapped = typeof t.image === 'string' ? recoverMediaUrl(t.image) : t.image;
      if (mapped !== t.image) {
        changed = true;
        return { ...t, image: mapped };
      }
      return t;
    });
  }

  if (!changed) return cat;
  return { ...cat, image: nextImage, types: nextTypes };
}

function recoverHeroSlides(slides) {
  if (!Array.isArray(slides)) return slides;
  let changed = false;
  const nextSlides = slides.map((s) => {
    if (!s || typeof s !== 'object') return s;
    const nextImg = recoverMediaUrl(s.image);
    const nextMob = recoverMediaUrl(s.mobileImage);
    if (nextImg !== s.image || nextMob !== s.mobileImage) {
      changed = true;
      return { ...s, image: nextImg, mobileImage: nextMob };
    }
    return s;
  });
  return { slides: nextSlides, changed };
}

function recoverLookbook(lookbook) {
  if (!lookbook || typeof lookbook !== 'object') return { lookbook, changed: false };
  let changed = false;
  const next = { ...lookbook };
  for (const key of ['image1', 'image2', 'image3']) {
    if (typeof next[key] === 'string') {
      const mapped = recoverMediaUrl(next[key]);
      if (mapped !== next[key]) {
        next[key] = mapped;
        changed = true;
      }
    }
  }
  return { lookbook: next, changed };
}

/**
 * Repairs frozen p0cbzhw6 URLs stored in the active database using recovered permanent URLs.
 * Unrecoverable newer p0cbzhw6 URLs are preserved untouched so nothing is overwritten with blank data.
 */
async function healFrozenCloudinaryUrls({ getCollection, getDoc, setDoc, deleteCache }) {
  const stats = { products: 0, categories: 0, settings: 0 };

  try {
    const products = await getCollection('products');
    for (const p of products) {
      const healed = recoverProductMedia(p);
      if (healed !== p) {
        await setDoc('products', p.id, {
          ...healed,
          updatedAt: new Date().toISOString()
        });
        await deleteCache(`product_${p.id}`);
        stats.products++;
      }
    }
    if (stats.products > 0) {
      await deleteCache('products');
      await deleteCache('inventory');
    }

    const categories = await getCollection('categories');
    for (const c of categories) {
      const healed = recoverCategoryMedia(c);
      if (healed !== c) {
        await setDoc('categories', c.id, healed);
        stats.categories++;
      }
    }
    if (stats.categories > 0) {
      await deleteCache('categories_all');
      await deleteCache('categories');
    }

    const heroDoc = await getDoc('settings', 'hero');
    if (heroDoc && Array.isArray(heroDoc.slides)) {
      const { slides: healedSlides, changed } = recoverHeroSlides(heroDoc.slides);
      if (changed) {
        await setDoc('settings', 'hero', { ...heroDoc, slides: healedSlides });
        await deleteCache('settings_hero');
        stats.settings++;
      }
    }

    const lookbookDoc = await getDoc('settings', 'lookbook');
    if (lookbookDoc) {
      const { lookbook: healedLb, changed } = recoverLookbook(lookbookDoc);
      if (changed) {
        await setDoc('settings', 'lookbook', healedLb);
        await deleteCache('settings_lookbook');
        stats.settings++;
      }
    }

    if (stats.products > 0 || stats.categories > 0 || stats.settings > 0) {
      console.log('[MediaRecovery] Healed frozen Cloudinary URLs in DB:', stats);
    }
  } catch (err) {
    console.warn('[MediaRecovery] Startup heal skipped/failed:', err.message);
  }

  return stats;
}

module.exports = {
  recoverMediaUrl,
  recoverProductMedia,
  recoverCategoryMedia,
  recoverHeroSlides,
  recoverLookbook,
  healFrozenCloudinaryUrls
};
