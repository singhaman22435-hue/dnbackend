require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const helmet = require('helmet');
const xss = require('xss-clean');
const hpp = require('hpp');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');

const authRouter = require('./routes/auth');
const customerAuthRouter = require('./routes/customerAuth');
const ordersRouter = require('./routes/orders');
const productsRouter = require('./routes/products');
const categoriesRouter = require('./routes/categories');
const inventoryRouter = require('./routes/inventory');
const usersRouter = require('./routes/users');
const dashboardRouter = require('./routes/dashboard');
const promosRouter = require('./routes/promos');
const uploadRouter = require('./routes/upload');
const liveRouter = require('./routes/live');
const downloadsRouter = require('./routes/downloads');
const settingsRouter = require('./routes/settings');
const staffRouter = require('./routes/staff');
const { router: mediaRouter } = require('./routes/media');
const { healFrozenCloudinaryUrls } = require('./utils/mediaRecovery');
const { getCollection, getDoc, setDoc } = require('./middleware/db');
const { deleteCache } = require('./utils/cache');
const app = express();
const PORT = process.env.PORT || 3001;

// Trust the first proxy (Render/Cloudflare) for rate limiting and IP
app.set('trust proxy', 1);

// ─── Middleware ───────────────────────────────────────────────
const allowedOrigins = process.env.NODE_ENV === 'production' 
  ? [
      'https://dnshoppy.onrender.com',
      'https://dnbackend-y3x6.onrender.com',
      'https://dnshoppyfrontend.pages.dev',
      'https://dnshoppy.in',
      'https://www.dnshoppy.in'
    ]
  : [
      'http://localhost:5173',
      'http://localhost:5174',
      'http://localhost:3000',
      'https://dnshoppy.onrender.com',
      'https://dnbackend-y3x6.onrender.com',
      'https://dnshoppyfrontend.pages.dev',
      'https://dnshoppy.in',
      'https://www.dnshoppy.in'
    ];

const isAllowedOrigin = (origin, req) => {
  if (!origin || origin === 'null') return false;
  if (allowedOrigins.includes(origin)) return true;
  if (origin === 'https://dnshoppyfrontend.pages.dev' || origin.endsWith('.dnshoppyfrontend.pages.dev')) return true;
  if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }
  const host = req?.get?.('host');
  if (host && (origin === `https://${host}` || origin === `http://${host}`)) {
    return true;
  }
  return false;
};

app.use(cors({ 
  origin: function(origin, callback) {
    if (!origin || isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  }, 
  credentials: true 
}));
app.use(express.json({ 
  limit: '10mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());

// Prevent prototype pollution across JSON body, query, and params
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const stripDangerousKeys = (value, depth = 0) => {
  if (!value || typeof value !== 'object' || depth > 12) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      stripDangerousKeys(value[i], depth + 1);
    }
    return value;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      delete value[key];
    } else {
      stripDangerousKeys(value[key], depth + 1);
    }
  }
  return value;
};
app.use((req, res, next) => {
  stripDangerousKeys(req.body);
  stripDangerousKeys(req.query);
  stripDangerousKeys(req.params);
  next();
});

// CSRF defense-in-depth for cookie-authenticated mutations & foreign origins
app.use((req, res, next) => {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
  const pathOnly = (req.originalUrl || '').split('?')[0];
  if (pathOnly === '/api/orders/razorpay/webhook') return next();

  const originHeader = req.headers.origin;
  if (originHeader && !isAllowedOrigin(originHeader, req)) {
    return res.status(403).json({ error: 'Cross-site request blocked.' });
  }

  const hasAuthCookie = Boolean(req.cookies?.dn_admin_token || req.cookies?.dn_customer_token);
  const hasExplicitAuthHeader = Boolean(
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) ||
    req.headers['x-upload-token']
  );

  if (hasAuthCookie && !hasExplicitAuthHeader) {
    let requestOrigin = originHeader || '';
    if (!requestOrigin && req.headers.referer) {
      try {
        requestOrigin = new URL(req.headers.referer).origin;
      } catch {
        requestOrigin = '';
      }
    }
    if (!isAllowedOrigin(requestOrigin, req)) {
      return res.status(403).json({ error: 'Cross-site request rejected: invalid origin.' });
    }
  }

  next();
});

// ─── Security Middleware ───────────────────────────────────────
// Set security HTTP headers (helmet) with CSP configured for images
app.use(helmet({ 
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:", "http:"],
      connectSrc: [
        "'self'",
        "https://dnshoppy.onrender.com",
        "https://dnbackend-y3x6.onrender.com",
        "https://dnshoppy.in",
        "https://www.dnshoppy.in"
      ]
    }
  },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  crossOriginEmbedderPolicy: false, // disabled to allow external images
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// Prevent XSS attacks
app.use(xss());

// Prevent HTTP param pollution
app.use(hpp());

// Rate limiting: Higher limits for browsing, strict for mutations
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 mins
  max: 500, // Up from 200 — supports ~10k daily users browsing
  message: { status: 'error', message: 'Too many requests from this IP, please try again after 15 minutes.' },
  skip: (req) => req.method === 'GET' && (req.path.startsWith('/products') || req.path.startsWith('/media') || req.originalUrl.startsWith('/api/products') || req.originalUrl.startsWith('/api/media'))
});
app.use('/api', limiter);

// The /api/orders route has its own internal strict rate limiting for order creation (3 per day)
// so we don't need a blanket limiter here which blocks Admin operations.

// Strict Rate Limiting for Auth Routes to prevent brute-force attacks
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 mins
  max: 5, // Limit each IP to 5 login requests per windowMs
  message: { status: 'error', message: 'Too many login attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const authActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { status: 'error', message: 'Too many authentication attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/auth/login', authLimiter);
app.use('/api/customerAuth/login', authLimiter);
app.use('/api/auth/change-password', authActionLimiter);
app.use('/api/customerAuth/register', authActionLimiter);
app.use('/api/customerAuth/google', authActionLimiter);

// Serve uploaded files statically
// Serve uploaded images with strong caching (30 days) to save bandwidth and improve performance
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  maxAge: '30d',
  immutable: true,
  dotfiles: 'deny'
}));

// ─── Routes ──────────────────────────────────────────────────
app.use('/api/auth',         authRouter);
app.use('/api/customerAuth', customerAuthRouter);
app.use('/api/orders',       ordersRouter);
app.use('/api/products',   productsRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/inventory',  inventoryRouter);
app.use('/api/users',      usersRouter);
app.use('/api/dashboard',  dashboardRouter);
app.use('/api/promos',     promosRouter);
app.use('/api/upload',     uploadRouter);
app.use('/api/live',       liveRouter);
app.use('/api/downloads',  downloadsRouter);
app.use('/api/settings',   settingsRouter);
app.use('/api/staff',      staffRouter);
app.use('/api/media',      mediaRouter);
// ─── Simple Subscribe Endpoint with Rate Limiting ───────────────────
const { addDoc } = require('./middleware/db');
const subscribeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  message: { status: 'error', message: 'Too many subscribe attempts. Please try again later.' }
});

app.post('/api/subscribe', subscribeLimiter, async (req, res) => {
  try {
    const rawEmail = req.body?.email;
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    
    if (!email || !emailRegex.test(email) || email.length > 100) {
      return res.status(400).json({ error: 'Valid email address is required' });
    }
    
    await addDoc('subscribers', {
      email,
      subscribedAt: new Date().toISOString()
    });
    
    res.json({ success: true, message: 'Subscribed successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to process subscription' });
  }
});

// ─── Health check ────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'DN Shoppy API running', timestamp: new Date().toISOString() });
});

// ─── Root Route ──────────────────────────────
app.get('/', (req, res) => {
  res.send('DN Shoppy API is running properly! 🚀');
});

// ─── 404 & Global Safe Error Handlers ────────────────────────
app.use((req, res, next) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

app.use((err, req, res, next) => {
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed by CORS policy' });
  }
  console.error('Unhandled Server Error:', err.message);
  res.status(err.status || 500).json({
    error: process.env.NODE_ENV === 'production' ? 'An unexpected internal error occurred' : err.message
  });
});

// ─── Start ───────────────────────────────────────────────────
const server = process.env.DISABLE_SERVER_LISTEN === '1'
  ? null
  : app.listen(PORT, () => {
      console.log(`\n🟢 DN Shoppy API running on http://localhost:${PORT}`);
      console.log(`🔒 Security Hardened (CSRF / Timing-Safe HMAC / Server-Side Price Verification / Strict RBAC / Rate Limited)\n`);
      setTimeout(() => {
        healFrozenCloudinaryUrls({ getCollection, getDoc, setDoc, deleteCache });
      }, 1500);
    });

// ─── Anti-Crash & Graceful Shutdown ──────────────────────────
// Prevent Node from crashing on unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('🔥 Unhandled Rejection at:', promise, 'reason:', reason);
  // We log the error but DO NOT exit the process, keeping the API alive.
});

// Prevent Node from crashing on uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error('🔥 Uncaught Exception thrown:', err);
  // Log the error but keep the server running (use with caution in prod, but meets the 'never crash' requirement)
});

// Graceful shutdown
const gracefulShutdown = () => {
  console.log('🛑 Received shutdown signal, closing server gracefully...');
  if (!server) {
    process.exit(0);
  }
  server.close(() => {
    console.log('🛑 HTTP server closed.');
    process.exit(0);
  });
  
  // Force close after 10 seconds if connections are lingering
  setTimeout(() => {
    console.error('🛑 Forcing server shutdown after 10s timeout');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

module.exports = app;
