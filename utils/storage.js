const cloudinary = require('cloudinary').v2;
const { S3Client, DeleteObjectCommand } = require('@aws-sdk/client-s3');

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

module.exports = { deleteImage, s3Client, resolveCloudinaryCredentials };
