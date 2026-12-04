const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');

if (!process.env.JWT_SECRET) {
  console.error('🚨 CRITICAL: JWT_SECRET environment variable is not set! Using an ephemeral random key (sessions reset on restart).');
}

// ─── Strict Admin/Staff Auth Middleware ──────────────────────────
// Prevents customers or guests from accessing administrative APIs
const authMiddleware = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1] || req.cookies?.dn_admin_token;
  
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. No admin token provided.' });
  }
  
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    
    // Explicit Role Check: Must be super_admin, admin, or staff
    const validAdminRoles = ['super_admin', 'admin', 'staff'];
    if (!validAdminRoles.includes(decoded.role)) {
      return res.status(403).json({ error: 'Access denied: Administrator privileges required.' });
    }

    req.admin = decoded;
    req.user = decoded;
    
    // Role-Based Access Control (RBAC) Logic for staff members
    if (decoded.role === 'staff') {
      // Staff is strictly not permitted to delete any data across the system
      if (req.method === 'DELETE' || req.body?.action === 'delete') {
        return res.status(403).json({ error: 'Access denied: Staff members are not permitted to delete data.' });
      }

      const permissions = decoded.permissions || [];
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
        if (req.originalUrl.startsWith(route)) {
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

module.exports = { authMiddleware, customerAuthMiddleware, uploadAuthMiddleware, JWT_SECRET };
