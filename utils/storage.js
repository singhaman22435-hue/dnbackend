const cloudinary = require('cloudinary').v2;
const https = require('https');
const { S3Client, DeleteObjectCommand } = require('@aws-sdk/client-s3');

const CLOUDINARY_SAFE_CREDIT_PCT = 80; // Pause uploads at 80% (20/25 credits) so free tier never locks
const QUOTA_CACHE_TTL_MS = 15 * 60 * 1000;
const QUOTA_BLOCK_TTL_MS = 60 * 60 * 1000;
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;

let cloudinaryCooldownUntil = 0;
let cloudinaryQuotaCache = {
  checkedAt: 0,
  cloudName: '',
  safe: true,
  usedPct: 0,
  creditsUsage: 0,
  creditsLimit: 25,
  reason: 'unchecked'
};
let p0cProbeCache = { checkedAt: 0, alive: false, statusCode: 0 };

function markCloudinaryBlocked(cloudName = '', reason = 'limit') {
  cloudinaryCooldownUntil = Date.now() + QUOTA_BLOCK_TTL_MS;
  cloudinaryQuotaCache = {
    checkedAt: Date.now(),
    cloudName: cloudName || cloudinaryQuotaCache.cloudName,
    safe: false,
    usedPct: Math.max(cloudinaryQuotaCache.usedPct || 0, 100),
    creditsUsage: cloudinaryQuotaCache.creditsUsage || 0,
    creditsLimit: cloudinaryQuotaCache.creditsLimit || 25,
    reason
  };
}

function isCloudinaryCooldownActive() {
  return Date.now() < cloudinaryCooldownUntil;
}

async function isCloudinaryFreeQuotaSafe(creds, { forceRefresh = false } = {}) {
  if (!creds) return { safe: false, usedPct: 0, creditsUsage: 0, creditsLimit: 25, reason: 'missing_creds' };
  if (!forceRefresh && isCloudinaryCooldownActive()) {
    return { ...cloudinaryQuotaCache, safe: false };
  }
  if (
    !forceRefresh &&
    cloudinaryQuotaCache.cloudName === creds.cloud_name &&
    Date.now() - cloudinaryQuotaCache.checkedAt < QUOTA_CACHE_TTL_MS
  ) {
    return { ...cloudinaryQuotaCache };
  }

  try {
    const usage = await cloudinary.api.usage({
      cloud_name: creds.cloud_name,
      api_key: creds.api_key,
      api_secret: creds.api_secret,
      timeout: 4000
    });

    const creditsUsage = Number(usage?.credits?.usage ?? 0);
    const creditsLimit = Number(usage?.credits?.limit ?? 25);
    const permanentLimit = creditsLimit > 0 ? Math.min(creditsLimit, 25) : 25;
    const creditPct = (creditsUsage / permanentLimit) * 100;
    const metricPcts = [
      Number(usage?.credits?.used_percent ?? creditPct),
      Number(usage?.bandwidth?.used_percent ?? 0),
      Number(usage?.transformations?.used_percent ?? 0),
      Number(usage?.storage?.used_percent ?? 0),
      creditPct
    ].filter(Number.isFinite);
    const maxPct = metricPcts.length ? Math.max(...metricPcts) : 0;

    const safe = maxPct < CLOUDINARY_SAFE_CREDIT_PCT;
    if (!safe) {
      cloudinaryCooldownUntil = Date.now() + QUOTA_BLOCK_TTL_MS;
      console.warn(`[Cloudinary] Safety cap triggered for ${creds.cloud_name} (${maxPct.toFixed(1)}% >= ${CLOUDINARY_SAFE_CREDIT_PCT}%). Switching uploads to permanent fallback.`);
    } else {
      cloudinaryCooldownUntil = 0;
    }

    cloudinaryQuotaCache = {
      checkedAt: Date.now(),
      cloudName: creds.cloud_name,
      safe,
      usedPct: Number(maxPct.toFixed(2)),
      creditsUsage: Number(creditsUsage.toFixed(2)),
      creditsLimit,
      reason: safe ? 'ok' : 'safety_cap_reached'
    };
    return { ...cloudinaryQuotaCache };
  } catch (err) {
    const errMsg = err?.error?.message || err?.message || 'usage_check_failed';
    const httpCode = err?.error?.http_code || err?.http_code || 0;
    if (httpCode === 401 || httpCode === 402 || httpCode === 420 || /disabled|limit|quota/i.test(errMsg)) {
      markCloudinaryBlocked(creds.cloud_name, errMsg);
      return { ...cloudinaryQuotaCache, safe: false, reason: errMsg };
    }
    return { ...cloudinaryQuotaCache, safe: !isCloudinaryCooldownActive(), reason: errMsg };
  }
}

function headUrl(targetUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    try {
      const req = https.request(targetUrl, { method: 'HEAD', timeout: timeoutMs }, (res) => {
        res.resume();
        resolve(res.statusCode || 0);
      });
      req.on('timeout', () => {
        req.destroy();
        resolve(0);
      });
      req.on('error', () => resolve(0));
      req.end();
    } catch {
      resolve(0);
    }
  });
}

async function probeP0cAssetDelivery(sampleUrl, { forceRefresh = false } = {}) {
  if (!forceRefresh && Date.now() - p0cProbeCache.checkedAt < PROBE_CACHE_TTL_MS) {
    return { ...p0cProbeCache };
  }
  const target = (typeof sampleUrl === 'string' && sampleUrl.includes('res.cloudinary.com/p0cbzhw6/'))
    ? sampleUrl
    : 'https://res.cloudinary.com/p0cbzhw6/image/upload/v1796369819/dnshoppy/cpvm4kdvt5azzaadqzvw.webp';

  const statusCode = await headUrl(target, 4000);
  const alive = statusCode >= 200 && statusCode < 300;
  p0cProbeCache = { checkedAt: Date.now(), alive, statusCode };
  return { ...p0cProbeCache };
}

/**
 * Resolves Cloudinary credentials from environment variables only (never hardcoded).
 * Supports CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET, CLOUDINARY_URL, and optional CLOUDINARY_LEGACY_* env vars.
 */
function parseCloudinaryUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'cloudinary:' || !parsed.hostname || !parsed.username || !parsed.password) {
      return null;
    }
    return {
      cloud_name: parsed.hostname,
      api_key: decodeURIComponent(parsed.username),
      api_secret: decodeURIComponent(parsed.password),
    };
  } catch {
    return null;
  }
}

function getPrimaryCloudinaryCredentials() {
  const fromUrl = parseCloudinaryUrl(process.env.CLOUDINARY_URL);
  const cloud_name = (process.env.CLOUDINARY_CLOUD_NAME || fromUrl?.cloud_name || '').trim();
  const api_key = (process.env.CLOUDINARY_API_KEY || fromUrl?.api_key || '').trim();
  const api_secret = (process.env.CLOUDINARY_API_SECRET || fromUrl?.api_secret || '').trim();
  if (!cloud_name || !api_key || !api_secret) return null;
  return { cloud_name, api_key, api_secret };
}

function resolveCloudinaryCredentials(preferredCloud = null) {
  const primary = getPrimaryCloudinaryCredentials();
  if (!preferredCloud) return primary;

  if (primary && primary.cloud_name === preferredCloud) {
    return primary;
  }

  const legacyCloud = (process.env.CLOUDINARY_LEGACY_CLOUD_NAME || '').trim();
  const legacyKey = (process.env.CLOUDINARY_LEGACY_API_KEY || '').trim();
  const legacySecret = (process.env.CLOUDINARY_LEGACY_API_SECRET || '').trim();
  if (legacyCloud && legacyCloud === preferredCloud && legacyKey && legacySecret) {
    return { cloud_name: legacyCloud, api_key: legacyKey, api_secret: legacySecret };
  }

  return primary && !preferredCloud ? primary : null;
}

const primaryCloudinary = getPrimaryCloudinaryCredentials();
if (primaryCloudinary) {
  cloudinary.config(primaryCloudinary);
}

// ─── Configure Cloudflare R2 ───
let s3Client = null;
if (process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET_NAME) {
  s3Client = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    }
  });
}

function extractPublicId(url) {
  if (!url || typeof url !== 'string') return null;
  const clean = url.split('?')[0];
  const uploadIdx = clean.indexOf('/upload/');
  if (uploadIdx === -1) return null;
  const afterUpload = clean.substring(uploadIdx + 8);
  const parts = afterUpload.split('/');
  
  const nonTransformParts = [];
  let foundVersionOrPublic = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!foundVersionOrPublic) {
      if (/^v\d+$/.test(part)) {
        foundVersionOrPublic = true;
        continue;
      }
      if (part.includes(',') || part.startsWith('w_') || part.startsWith('h_') || part.startsWith('c_') || part.startsWith('f_') || part.startsWith('q_')) {
        continue;
      }
    }
    nonTransformParts.push(part);
  }
  const fileWithExt = nonTransformParts.join('/');
  return fileWithExt.substring(0, fileWithExt.lastIndexOf('.')) || fileWithExt;
}

/**
 * Checks the image URL and deletes it from the respective storage provider
 */
const deleteImage = async (imageUrl) => {
  try {
    if (!imageUrl || typeof imageUrl !== 'string') return;

    // 0. Delete from Postgres dn_media store
    if (imageUrl.includes('/api/media/')) {
      const { deleteMediaByUrl } = require('../routes/media');
      await deleteMediaByUrl(imageUrl);
      return;
    }

    // Never attempt API cleanup on static recovered files or known dead cloud
    if (imageUrl.includes('/media/') || imageUrl.includes('res.cloudinary.com/p0cbzhw6/')) {
      return;
    }
    
    // 1. Delete from Cloudinary
    if (imageUrl.includes('res.cloudinary.com')) {
      const publicId = extractPublicId(imageUrl);
      if (!publicId) return;

      const cloudMatch = imageUrl.match(/res\.cloudinary\.com\/([^/]+)\//);
      const urlCloud = cloudMatch ? cloudMatch[1] : null;
      const creds = resolveCloudinaryCredentials(urlCloud);
      if (!creds) {
        console.warn(`Cloudinary delete skipped: credentials for cloud '${urlCloud || 'default'}' are not configured in environment variables.`);
        return;
      }

      const res = await cloudinary.uploader.destroy(publicId, {
        cloud_name: creds.cloud_name,
        api_key: creds.api_key,
        api_secret: creds.api_secret,
        invalidate: true
      });
      console.log(`Cloudinary image deleted: ${publicId} from ${creds.cloud_name} ->`, res.result);
      return;
    }

    // 2. Delete from Cloudflare R2
    if (process.env.R2_PUBLIC_URL && imageUrl.startsWith(process.env.R2_PUBLIC_URL)) {
      if (!s3Client) return;
      
      // Extract the object key from the public URL
      const objectKey = imageUrl.replace(process.env.R2_PUBLIC_URL, '').replace(/^\//, '');
      
      const command = new DeleteObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: objectKey,
      });

      await s3Client.send(command);
      console.log(`Deleted R2 image: ${objectKey}`);
      return;
    }

  } catch (error) {
    console.error('Failed to delete image:', error.message);
  }
};

module.exports = {
  deleteImage,
  s3Client,
  resolveCloudinaryCredentials,
  getPrimaryCloudinaryCredentials,
  isCloudinaryFreeQuotaSafe,
  markCloudinaryBlocked,
  isCloudinaryCooldownActive,
  probeP0cAssetDelivery
};
