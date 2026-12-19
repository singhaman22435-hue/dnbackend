const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const cloudinary = require('cloudinary').v2;
const { PutObjectCommand } = require('@aws-sdk/client-s3');
const {
  s3Client,
  resolveCloudinaryCredentials,
  isCloudinaryFreeQuotaSafe,
  markCloudinaryBlocked,
  isCloudinaryCooldownActive
} = require('../utils/storage');
const { getDoc, setDoc, deleteDoc } = require('../middleware/db');
const { authMiddleware, uploadAuthMiddleware, JWT_SECRET } = require('../middleware/auth');
const { saveMediaBuffer } = require('./media');

// Create uploads directory if it doesn't exist
const isVercel = process.env.VERCEL === '1';
const uploadDir = isVercel ? '/tmp/uploads' : path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Multer config
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const ext = path.extname(file.originalname || '').toLowerCase();
    const base = path.basename(file.originalname || 'file', ext).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'upload';
    cb(null, `${base}-${uniqueSuffix}${ext}`);
  }
});

// Allowed extensions & mime types for security
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.mp4', '.webm']);
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
  'video/mp4',
  'video/webm'
]);

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();

  if (ALLOWED_EXTENSIONS.has(ext) && ALLOWED_MIME_TYPES.has(mime)) {
    cb(null, true);
  } else {
    cb(new Error('Security Error: Only image (JPEG, PNG, WebP) and video (MP4, WebM) files are permitted.'));
  }
};

const upload = multer({ 
  storage: storage,
  fileFilter: fileFilter,
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB limit
});

router.post('/', uploadAuthMiddleware, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // 1. Prioritize Cloudflare R2
    if (s3Client && process.env.R2_PUBLIC_URL && process.env.R2_BUCKET_NAME) {
      try {
        const fileContent = fs.readFileSync(req.file.path);
        const fileName = `uploads/${Date.now()}-${req.file.filename}`;
        
        const command = new PutObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: fileName,
          Body: fileContent,
          ContentType: req.file.mimetype,
        });

        await s3Client.send(command);
        fs.unlinkSync(req.file.path); // delete local
        
        // Return the public URL
        const publicUrl = `${process.env.R2_PUBLIC_URL.replace(/\/$/, '')}/${fileName}`;
        return res.json({ url: publicUrl });
      } catch (err) {
        console.error('R2 Error:', err);
        throw new Error(`Cloudflare R2 Upload Failed: ${err.message}. Please check your R2 API keys and Bucket name.`);
      }
    }

    // 2. Cloudinary Upload (only if configured, under 80% free credit cap, and not on cooldown)
    const cloudinaryConfig = resolveCloudinaryCredentials();
    if (cloudinaryConfig && !isCloudinaryCooldownActive()) {
      try {
        const quota = await isCloudinaryFreeQuotaSafe(cloudinaryConfig);
        if (quota.safe) {
          const mime = (req.file.mimetype || '').toLowerCase();
          const isImageUpload = mime.startsWith('image/') && !mime.includes('gif');
          const isAlreadyCompressedWebp = mime === 'image/webp' && req.file.size <= 600 * 1024;
          const uploadOptions = {
            folder: 'dnshoppy',
            resource_type: isImageUpload ? 'image' : 'auto',
            ...(isImageUpload && !isAlreadyCompressedWebp ? {
              format: 'webp',
              transformation: [
                { width: 900, height: 1200, crop: 'limit' },
                { quality: 'auto:eco' }
              ]
            } : {})
          };

          const result = await cloudinary.uploader.upload(req.file.path, {
            ...uploadOptions,
            ...cloudinaryConfig
          });

          if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
          return res.json({ url: result.secure_url });
        }
      } catch (err) {
        const errMsg = err?.error?.message || err?.message || '';
        const httpCode = err?.error?.http_code || err?.http_code;
        if (httpCode === 401 || httpCode === 402 || httpCode === 420 || /disabled|limit|quota/i.test(errMsg)) {
          markCloudinaryBlocked(cloudinaryConfig.cloud_name, errMsg);
        }
        console.warn('Cloudinary upload failed, falling back to permanent storage:', errMsg || err);
        if (!fs.existsSync(req.file.path)) {
          throw new Error('Cloudinary upload failed: ' + (errMsg || 'Unknown error'));
        }
      }
    }

    // 3. Fallback to ImgBB
    const imgbbKey = process.env.IMGBB_API_KEY;
    if (imgbbKey && fs.existsSync(req.file.path)) {
      const fileData = fs.readFileSync(req.file.path, { encoding: 'base64' });
      const boundary = '----WebKitFormBoundary' + Math.random().toString(16).substring(2);
      
      const postData = `--${boundary}\r\n` +
                       `Content-Disposition: form-data; name="key"\r\n\r\n` +
                       `${imgbbKey}\r\n` +
                       `--${boundary}\r\n` +
                       `Content-Disposition: form-data; name="image"\r\n\r\n` +
                       `${fileData}\r\n` +
                       `--${boundary}--\r\n`;

      const options = {
        hostname: 'api.imgbb.com',
        path: '/1/upload',
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': Buffer.byteLength(postData)
        }
      };

      try {
        await new Promise((resolve, reject) => {
          const request = https.request(options, (response) => {
            let data = '';
            response.on('data', chunk => data += chunk);
            response.on('end', () => {
              try {
                const result = JSON.parse(data);
                if (result.success) {
                  if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
                  res.json({ url: result.data.url });
                  resolve();
                } else {
                  reject(new Error(result.error?.message || 'ImgBB upload failed'));
                }
              } catch (e) {
                reject(e);
              }
            });
          });

          request.on('error', (e) => reject(e));
          request.write(postData);
          request.end();
        });
        return;
      } catch (imgbbErr) {
        console.warn('ImgBB upload failed, falling back to permanent DB storage:', imgbbErr.message);
      }
    }

    // 4. Permanent Database Media Fallback for images (persists across Render redeploys + CDN-cached)
    const isImageFile = (req.file.mimetype || '').startsWith('image/');
    if (isImageFile && req.file.size <= 5 * 1024 * 1024) {
      const buf = fs.readFileSync(req.file.path);
      const mediaId = `med_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
      const mediaUrl = await saveMediaBuffer({
        id: mediaId,
        mime: req.file.mimetype,
        buffer: buf
      });
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.json({ url: mediaUrl });
    }

    // 5. Local fallback (dev only / oversized files)
    const fileUrl = `/uploads/${req.file.filename}`;
    res.json({ url: fileUrl });
    
  } catch (error) {
    console.error('Upload Error:', error);
    res.status(500).json({ error: error.message || 'Failed to upload file' });
  }
});

// ==========================================
// MOBILE TO LAPTOP UPLOAD SESSION LOGIC
// ==========================================
const mobileUploadSessions = new Map();

// Mint a short-lived upload session + token for mobile QR uploads (admin/staff only)
router.post('/session-token', authMiddleware, (req, res) => {
  const sessionId = `${Date.now().toString(36)}${crypto.randomBytes(6).toString('hex')}`;
  const uploadToken = jwt.sign(
    { purpose: 'mobile_upload', sessionId, role: 'mobile_uploader' },
    JWT_SECRET,
    { expiresIn: '30m' }
  );
  res.json({ sessionId, uploadToken });
});

// Polled by the laptop
router.get('/session/:sessionId', authMiddleware, async (req, res) => {
  const { sessionId } = req.params;
  try {
    // 1. Check in-memory map first (instant if same instance)
    if (mobileUploadSessions.has(sessionId)) {
      const data = mobileUploadSessions.get(sessionId);
      if (data.status === 'completed' && data.urls && data.urls.length > 0) {
        mobileUploadSessions.delete(sessionId);
        try { await deleteDoc('upload_sessions', sessionId); } catch (e) {}
        return res.json({ status: 'completed', urls: data.urls });
      }
    }
    
    // 2. Check Neon Postgres DB (persistent across all serverless lambda instances)
    const dbSession = await getDoc('upload_sessions', sessionId);
    if (dbSession && dbSession.status === 'completed' && dbSession.urls && dbSession.urls.length > 0) {
      try { await deleteDoc('upload_sessions', sessionId); } catch (e) {}
      return res.json({ status: 'completed', urls: dbSession.urls });
    }
    
    res.json({ status: 'pending' });
  } catch (err) {
    console.error('Session get error:', err);
    res.json({ status: 'pending' });
  }
});

const { isSafeHttpUrl } = require('../utils/validators');
const isValidUploadedMediaUrl = (url) => Boolean(url && typeof url === 'string' && url.trim()) && isSafeHttpUrl(url, { allowUploadRelative: true, httpsOnly: true });

// Hit by the mobile phone after uploading media
router.post('/session/:sessionId', uploadAuthMiddleware, express.json(), async (req, res) => {
  const { sessionId } = req.params;
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(String(sessionId || ''))) {
    return res.status(400).json({ error: 'Invalid upload session ID' });
  }
  if (req.uploadAuth && req.uploadAuth.sessionId !== sessionId) {
    return res.status(403).json({ error: 'Upload token does not match this session' });
  }
  const { urls } = req.body;
  
  if (!urls || !Array.isArray(urls) || urls.length === 0 || urls.length > 20) {
    return res.status(400).json({ error: 'Valid urls array (1-20 items) is required' });
  }
  const cleanUrls = urls.map(u => (typeof u === 'string' ? u.trim() : '')).filter(Boolean);
  if (cleanUrls.length !== urls.length || !cleanUrls.every(isValidUploadedMediaUrl)) {
    return res.status(400).json({ error: 'All upload URLs must be valid HTTPS or /uploads/ URLs' });
  }

  // 1. Store in memory
  mobileUploadSessions.set(sessionId, { status: 'completed', urls: cleanUrls });

  // 2. Store in Postgres DB
  try {
    await setDoc('upload_sessions', sessionId, {
      status: 'completed',
      urls: cleanUrls,
      createdAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('Session DB save error:', err);
  }

  res.json({ success: true, message: 'Sent to laptop successfully' });
});

module.exports = router;
