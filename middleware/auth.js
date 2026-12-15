const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getDoc } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');

if (!process.env.JWT_SECRET) {
  console.error('🚨 CRITICAL: JWT_SECRET environment variable is not set! Using an ephemeral random key (sessions reset on restart).');
}

const VALID_ADMIN_ROLES = ['super_admin', 'admin', 'staff'];
const ADMIN_CACHE_TTL_MS = 15 * 1000;
const adminCache = new Map();
let bootstrapAdminResolver = null;

function setBootstrapAdminResolver(fn) {
  bootstrapAdminResolver = fn;
}

function invalidateAdminCache(adminId) {
  if (adminId) {
    adminCache.delete(String(adminId));
  } else {
    adminCache.clear();
  }
}

async function resolveActiveAdmin(adminId) {
  const key = String(adminId || '');
  if (!key) return null;

  const cached = adminCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.record;
  }

  let record = await getDoc('admins', key);
  if (!record && bootstrapAdminResolver) {
    record = await bootstrapAdminResolver(key);
  }

  if (record) {
    adminCache.set(key, { record, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS });
  } else {
    adminCache.delete(key);
  }
  return record;
}

function extractAdminToken(req) {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  return bearerToken || req.cookies?.dn_admin_token || null;
}

async function tryVerifyAdminRequest(req) {
  const token = extractAdminToken(req);
  if (!token) return null;

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!VALID_ADMIN_ROLES.includes(decoded.role)) return null;

    const activeAdmin = await resolveActiveAdmin(decoded.id);
    if (!activeAdmin || activeAdmin.disabled === true) return null;

    const currentVersion = Number(activeAdmin.tokenVersion || 0);
    const tokenVersion = Number(decoded.tokenVersion || 0);
    if (currentVersion !== tokenVersion) return null;

    const effectiveRole = activeAdmin.role || decoded.role;
    if (!VALID_ADMIN_ROLES.includes(effectiveRole)) return null;

    return {
      ...decoded,
      username: activeAdmin.username || decoded.username,
      name: activeAdmin.name || decoded.name,
      role: effectiveRole,
      permissions: Array.isArray(activeAdmin.permissions) ? activeAdmin.permissions : (decoded.permissions || []),
      tokenVersion: currentVersion
    };
  } catch {
    return null;
  }
}

async function tryVerifyCustomerRequest(req) {
  const bearerToken = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : null;
  const token = bearerToken || req.cookies?.dn_customer_token || null;
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded?.role === 'customer') return decoded;
    return null;
  } catch {
    return null;
  }
}

function getOrderAccessKey(orderId) {
  if (!orderId) return '';
  return crypto.createHmac('sha256', JWT_SECRET).update(`order-access:${String(orderId)}`).digest('hex').slice(0, 32);
}

function verifyOrderAccessKey(orderId, providedKey) {
  if (!orderId || typeof providedKey !== 'string' || !providedKey) return false;
  const expected = getOrderAccessKey(orderId);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(providedKey.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

// ─── Strict Admin/Staff Auth Middleware ──────────────────────────
// Prevents customers or guests from accessing administrative APIs
const authMiddleware = async (req, res, next) => {
  const token = extractAdminToken(req);

  if (!token) {
    return res.status(401).json({ error: 'Authentication required. No admin token provided.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    if (!VALID_ADMIN_ROLES.includes(decoded.role)) {
      return res.status(403).json({ error: 'Access denied: Administrator privileges required.' });
    }

    const activeAdmin = await resolveActiveAdmin(decoded.id);
    if (!activeAdmin || activeAdmin.disabled === true) {
      return res.status(401).json({ error: 'Session revoked or account disabled. Please log in again.' });
    }

    const currentVersion = Number(activeAdmin.tokenVersion || 0);
    const tokenVersion = Number(decoded.tokenVersion || 0);
    if (currentVersion !== tokenVersion) {
      return res.status(401).json({ error: 'Session expired after account update. Please log in again.' });
    }

    const effectiveUser = {
      ...decoded,
      username: activeAdmin.username || decoded.username,
      name: activeAdmin.name || decoded.name,
      role: activeAdmin.role || decoded.role,
      permissions: Array.isArray(activeAdmin.permissions) ? activeAdmin.permissions : (decoded.permissions || []),
      tokenVersion: currentVersion
    };

    if (!VALID_ADMIN_ROLES.includes(effectiveUser.role)) {
      return res.status(403).json({ error: 'Access denied: Administrator privileges required.' });
    }

    req.admin = effectiveUser;
    req.user = effectiveUser;

    // Role-Based Access Control (RBAC) Logic for staff members
    if (effectiveUser.role === 'staff') {
      // Staff is strictly not permitted to delete any data across the system
      if (req.method === 'DELETE' || req.body?.action === 'delete') {
        return res.status(403).json({ error: 'Access denied: Staff members are not permitted to delete data.' });
      }

      const pathOnly = (req.originalUrl || '').split('?')[0];
      if (pathOnly.startsWith('/api/staff') || pathOnly.startsWith('/api/settings/migrate-p0c')) {
        return res.status(403).json({ error: 'Access denied: Super Admin or Admin privileges required.' });
      }

      const permissions = effectiveUser.permissions || [];
      const moduleMap = {
        '/api/orders': 'orders',
        '/api/products': 'products',
        '/api/categories': 'categories',
        '/api/promos': 'promotions',
        '/api/live': 'live',
        '/api/inventory': 'inventory',
        '/api/users': 'users',
        '/api/settings': 'settings'
      };

      for (const [route, requiredPerm] of Object.entries(moduleMap)) {
        if (pathOnly.startsWith(route)) {
          if (!permissions.includes(requiredPerm)) {
            return res.status(403).json({ error: `Access denied: Missing '${requiredPerm}' permission.` });
          }
          break;
        }
      }
    }

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired session. Please log in again.' });
  }
};

// ─── Customer Auth Middleware ────────────────────────────────────
// For customer endpoints like order tracking and profile history
const customerAuthMiddleware = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1] || req.cookies?.dn_customer_token || req.cookies?.dn_admin_token;
  
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
};

// ─── Upload Auth Middleware (Admin/Staff OR scoped Mobile Upload token) ───────
const uploadAuthMiddleware = (req, res, next) => {
  const bearerToken = req.headers.authorization?.split(' ')[1];
  const uploadHeaderToken = req.headers['x-upload-token'];
  const adminToken = bearerToken || req.cookies?.dn_admin_token;

  if (uploadHeaderToken) {
    try {
      const decoded = jwt.verify(uploadHeaderToken, JWT_SECRET);
      if (decoded.purpose === 'mobile_upload' && decoded.role === 'mobile_uploader') {
        req.uploadAuth = decoded;
        return next();
      }
    } catch {
      return res.status(401).json({ error: 'Invalid or expired upload session token.' });
    }
  }

  if (bearerToken) {
    try {
      const decoded = jwt.verify(bearerToken, JWT_SECRET);
      if (decoded.purpose === 'mobile_upload' && decoded.role === 'mobile_uploader') {
        req.uploadAuth = decoded;
        return next();
      }
    } catch {
      // Fall through to standard admin check below for accurate error handling
    }
  }

  if (!adminToken) {
    return res.status(401).json({ error: 'Authentication required to upload media.' });
  }

  return authMiddleware(req, res, next);
};

module.exports = {
  authMiddleware,
  customerAuthMiddleware,
  uploadAuthMiddleware,
  JWT_SECRET,
  setBootstrapAdminResolver,
  invalidateAdminCache,
  resolveActiveAdmin,
  tryVerifyAdminRequest,
  tryVerifyCustomerRequest,
  getOrderAccessKey,
  verifyOrderAccessKey
};
