const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const XLSX = require('xlsx');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { getCollection, getDoc, addDoc, setDoc, deleteDoc, pgPool } = require('../middleware/db');
const {
  authMiddleware,
  customerAuthMiddleware,
  tryVerifyAdminRequest,
  tryVerifyCustomerRequest,
  getOrderAccessKey,
  verifyOrderAccessKey
} = require('../middleware/auth');
const { deleteCache } = require('../utils/cache');
const { isSafeHttpUrl: baseSafeHttpUrl } = require('../utils/validators');

// Simple in-memory rate limiter to prevent fake order spam (10 orders per 24hrs per IP)
const orderRateLimits = new Map();

const trackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: { error: 'Too many order lookup attempts. Please wait a few minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: { error: 'Too many payment attempts. Please try again shortly.' },
  standardHeaders: true,
  legacyHeaders: false
});

const isSafeHttpUrl = (val) => baseSafeHttpUrl(val, { allowUploadRelative: true });

const maskName = (name) => {
  if (!name || typeof name !== 'string') return 'Customer';
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .map(part => (part.length <= 1 ? '*' : `${part[0]}${'*'.repeat(Math.min(4, part.length - 1))}`))
    .join(' ');
};

const maskPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '******';
  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
};

// Strips sensitive customer PII & internal payment tokens for public/unauthenticated lookups
const sanitizePublicOrder = (order) => {
  if (!order) return null;
  return {
    id: order.id,
    createdAt: order.createdAt,
    date: order.date,
    time: order.time,
    customer: {
      name: maskName(order.customer?.name),
      phone: maskPhone(order.customer?.phone),
      email: '',
      address: '',
      city: order.customer?.city || '',
      state: order.customer?.state || '',
      pincode: order.customer?.pincode || ''
    },
    items: Array.isArray(order.items) ? order.items : [],
    subtotal: order.subtotal,
    discount: order.discount,
    delivery: order.delivery,
    total: order.total,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus,
    courierName: order.courierName || '',
    trackingId: order.trackingId || '',
    trackingUrl: isSafeHttpUrl(order.trackingUrl) ? (order.trackingUrl || '') : '',
    promoCode: order.promoCode || null,
    paidAt: order.paidAt || null,
    accessRestricted: true
  };
};

// Helper to get Razorpay configuration strictly from environment variables
async function getRazorpayConfig() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret) {
    throw new Error('Razorpay API credentials are not configured in server environment variables.');
  }
  return { keyId, keySecret };
}

// Automatically decrement stock for an order's items and clear products/inventory cache
async function decrementOrderStock(order) {
  if (!order || order.stockDecremented) return order;
  const items = order.items;
  if (!items || !Array.isArray(items) || items.length === 0) return order;

  let anyUpdated = false;
  for (const item of items) {
    const pId = item.productId || item.id;
    if (!pId) continue;

    try {
      const product = await getDoc('products', String(pId));
      if (product) {
        const updates = {};
        const qty = Math.max(1, parseInt(item.quantity, 10) || 1);

        // Decrement specific size stock if applicable
        if (item.selectedSize && product.sizeStock && product.sizeStock[item.selectedSize] !== undefined) {
          updates.sizeStock = { ...product.sizeStock };
          updates.sizeStock[item.selectedSize] = Math.max(0, (parseInt(updates.sizeStock[item.selectedSize], 10) || 0) - qty);
        }

        // Always decrement global stock as fallback/total
        if (product.stock !== undefined && product.stock !== null && product.stock !== '') {
          const currentStock = parseInt(product.stock, 10) || 0;
          updates.stock = Math.max(0, currentStock - qty);
        }

        if (Object.keys(updates).length > 0) {
          updates.updatedAt = new Date().toISOString();
          await setDoc('products', String(pId), { ...product, ...updates });
          anyUpdated = true;
        }
      }
    } catch (e) {
      console.error(`Failed to update stock for ${pId}:`, e);
    }
  }

  if (anyUpdated) {
    try {
      await deleteCache('products');
      await deleteCache('inventory');
    } catch (e) {
      console.error('Error invalidating products cache:', e);
    }
  }

  order.stockDecremented = true;
  await setDoc('orders', order.id, { ...order, stockDecremented: true });
  return order;
}

// Verify payment status with Razorpay API directly and mark as Paid if captured
async function checkAndSyncRazorpayPayment(order) {
  if (!order || order.paymentStatus === 'Paid' || !order.razorpayOrderId) {
    return order;
  }

  try {
    const { razorpay } = await getRazorpayInstance();
    const rzpOrder = await razorpay.orders.fetch(order.razorpayOrderId);

    if (rzpOrder && (rzpOrder.status === 'paid' || rzpOrder.amount_paid > 0)) {
      const payments = await razorpay.orders.fetchPayments(order.razorpayOrderId);
      const capturedPayment = payments?.items?.find(p => p.status === 'captured') || payments?.items?.[0];

      const updated = {
        ...order,
        paymentStatus: 'Paid',
        paymentMethod: 'Razorpay',
        razorpayPaymentId: capturedPayment ? capturedPayment.id : (order.razorpayPaymentId || `pay_sync_${Date.now()}`),
        orderStatus: order.orderStatus === 'Pending' ? 'Processing' : order.orderStatus,
        paidAt: capturedPayment?.created_at ? new Date(capturedPayment.created_at * 1000).toISOString() : new Date().toISOString()
      };

      await setDoc('orders', order.id, updated);
      await decrementOrderStock(updated);
      return updated;
    }
  } catch (err) {
    console.warn(`Could not sync Razorpay for order ${order.id}:`, err.message);
  }

  return order;
}

async function getRazorpayInstance() {
  const { keyId, keySecret } = await getRazorpayConfig();
  return {
    razorpay: new Razorpay({ key_id: keyId, key_secret: keySecret }),
    keyId,
    keySecret
  };
}


// ─── GET all orders ───────────────────────────────────────────
router.get('/', authMiddleware, async (req, res) => {
  try {
    let orders = await getCollection('orders');

    // Auto-sync recent pending orders (created in last 7 days) that have razorpayOrderId
    const recentPending = orders.filter(o => 
      o.paymentStatus !== 'Paid' && 
      o.razorpayOrderId && 
      o.createdAt && 
      (Date.now() - new Date(o.createdAt).getTime() < 7 * 24 * 60 * 60 * 1000)
    ).slice(0, 15);

    if (recentPending.length > 0) {
      let anySynced = false;
      for (const po of recentPending) {
        const synced = await checkAndSyncRazorpayPayment(po);
        if (synced && synced.paymentStatus === 'Paid') anySynced = true;
      }
      if (anySynced) {
        orders = await getCollection('orders');
      }
    }
    const { search, status, paymentStatus, date, page = 1, limit = 50 } = req.query;

    if (search) {
      const q = search.toLowerCase();
      orders = orders.filter(o =>
        (o.id && o.id.toLowerCase().includes(q)) ||
        (o.customer?.name && o.customer.name.toLowerCase().includes(q)) ||
        (o.customer?.phone && o.customer.phone.includes(q)) ||
        (o.customer?.pincode && o.customer.pincode.includes(q))
      );
    }
    if (status && status !== 'all') orders = orders.filter(o => o.orderStatus === status);
    if (paymentStatus && paymentStatus !== 'all') orders = orders.filter(o => o.paymentStatus === paymentStatus);
    if (date) orders = orders.filter(o => o.date === date);

    // Sort newest first
    orders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const total = orders.length;
    const start = (page - 1) * limit;
    const paginated = orders.slice(start, start + Number(limit));

    res.json({ orders: paginated, total, page: Number(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET logged-in user's orders ──────────────────────────────
router.get('/my-orders', customerAuthMiddleware, async (req, res) => {
  try {
    const userEmail = req.user.email ? req.user.email.toLowerCase() : req.user.id.toLowerCase();
    
    // Use DB-level filtering when Postgres is available (avoids full table scan)
    let myOrders;
    
    if (pgPool) {
      const result = await pgPool.query(
        `SELECT id, data FROM dn_store WHERE collection = 'orders' AND (data->'customer'->>'email') ILIKE $1 ORDER BY (data->>'createdAt') DESC`,
        [userEmail]
      );
      myOrders = result.rows.map(r => ({ id: r.id, ...r.data }));
    } else {
      let orders = await getCollection('orders');
      myOrders = orders.filter(o => o.customer?.email?.toLowerCase() === userEmail);
      myOrders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    
    res.json(myOrders);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET Razorpay public Key ID (public) ─────────────────────
router.get('/razorpay/key', async (req, res) => {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  res.json({ keyId: keyId || null, isConfigured: Boolean(keyId && process.env.RAZORPAY_KEY_SECRET) });
});

// ─── POST Razorpay Webhook ───────────────────────────────────
router.post('/razorpay/webhook', async (req, res) => {
  try {
    const { keySecret } = await getRazorpayConfig();
    const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || keySecret || '').trim();
    const signature = req.headers['x-razorpay-signature'];

    if (!webhookSecret || !signature) {
      return res.status(400).json({ error: 'Missing webhook signature or secret configuration' });
    }

    if (!req.rawBody || !Buffer.isBuffer(req.rawBody)) {
      return res.status(400).json({ error: 'Raw webhook payload is required for signature verification' });
    }

    const rawPayload = req.rawBody.toString('utf8');
    const digest = crypto.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');
    const digestBuf = Buffer.from(digest, 'utf8');
    const signatureBuf = Buffer.from(String(signature), 'utf8');
    if (digestBuf.length !== signatureBuf.length || !crypto.timingSafeEqual(digestBuf, signatureBuf)) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const event = req.body.event;
    if (event === 'payment.captured' || event === 'order.paid') {
      const payment = req.body.payload?.payment?.entity;
      const orderRzpId = payment?.order_id;
      const receipt = payment?.notes?.orderId || payment?.receipt;

      if (receipt) {
        const order = await getDoc('orders', receipt);
        const rzpOrderMatches = !order?.razorpayOrderId || !orderRzpId || order.razorpayOrderId === orderRzpId;
        if (order && order.paymentStatus !== 'Paid' && rzpOrderMatches) {
          const updatedOrder = await setDoc('orders', receipt, {
            ...order,
            paymentStatus: 'Paid',
            paymentMethod: 'Razorpay',
            razorpayPaymentId: payment.id,
            razorpayOrderId: orderRzpId || order.razorpayOrderId,
            orderStatus: order.orderStatus === 'Pending' ? 'Processing' : order.orderStatus,
            paidAt: new Date().toISOString()
          });
          await decrementOrderStock(updatedOrder);
        }
      }
    }

    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Webhook error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET track orders by Order ID or Phone number (public, PII-redacted) ───
router.get('/track/lookup', trackLimiter, async (req, res) => {
  try {
    const { query } = req.query;
    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ error: 'Order ID or phone number is required' });
    }
    const rawQ = query.trim();
    const qLower = rawQ.toLowerCase();
    const cleanPhone = rawQ.replace(/\D/g, '');
    const isOrderIdQuery = qLower.startsWith('ord-') && rawQ.length >= 8;
    const isFullPhoneQuery = cleanPhone.length === 10 || (cleanPhone.length === 12 && cleanPhone.startsWith('91'));

    if (!isOrderIdQuery && !isFullPhoneQuery) {
      return res.status(400).json({ error: 'Please enter a valid Order ID (e.g. ORD-...) or 10-digit mobile number' });
    }

    const isAdmin = Boolean(await tryVerifyAdminRequest(req));

    // 1. Check direct match by doc ID
    if (isOrderIdQuery) {
      const direct = await getDoc('orders', rawQ);
      if (direct) {
        return res.json([isAdmin ? direct : sanitizePublicOrder(direct)]);
      }
    }

    // 2. Search through orders collection
    const orders = await getCollection('orders');
    const matches = orders.filter(o => {
      const idMatch = isOrderIdQuery && o.id && o.id.toLowerCase() === qLower;
      const phoneDigits = o.customer?.phone ? o.customer.phone.toString().replace(/\D/g, '') : '';
      const phoneMatch = isFullPhoneQuery && phoneDigits.length >= 10 && phoneDigits.endsWith(cleanPhone.slice(-10));
      return idMatch || phoneMatch;
    });

    matches.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const capped = matches.slice(0, 10);
    res.json(isAdmin ? capped : capped.map(sanitizePublicOrder));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET single order (authorized admin / order access key gets full; public gets redacted summary) ──
router.get('/:id', trackLimiter, async (req, res) => {
  try {
    let order = await getDoc('orders', req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.paymentStatus !== 'Paid' && order.razorpayOrderId) {
      order = await checkAndSyncRazorpayPayment(order);
    }

    const isAdmin = Boolean(await tryVerifyAdminRequest(req));
    const customerUser = await tryVerifyCustomerRequest(req);
    const isOrderOwner = Boolean(
      customerUser && (
        (customerUser.email && order.customer?.email && String(customerUser.email).toLowerCase() === String(order.customer.email).toLowerCase()) ||
        (customerUser.phone && order.customer?.phone && String(customerUser.phone).replace(/\D/g, '').slice(-10) === String(order.customer.phone).replace(/\D/g, '').slice(-10))
      )
    );
    const providedKey = req.headers['x-order-key'] || req.query.key;
    const hasAccessKey = verifyOrderAccessKey(order.id, typeof providedKey === 'string' ? providedKey : '');

    if (isAdmin || isOrderOwner || hasAccessKey) {
      return res.json(order);
    }
    res.json(sanitizePublicOrder(order));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── POST create order (from frontend checkout) ──────────────
router.post('/', async (req, res) => {
  try {
    const { customer, items, discount, paymentMethod, paymentStatus, promoCode } = req.body;

    // Validate mandatory customer fields
    const required = ['name', 'phone', 'address', 'pincode'];
    for (const f of required) {
      if (!customer?.[f] || !String(customer[f]).trim()) {
        return res.status(400).json({ error: `Customer ${f} is required` });
      }
    }

    // Validate phone and pincode strictly
    const phoneStr = (customer.phone || '').toString().replace(/\D/g, '');
    if (phoneStr.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit phone number.' });
    }
    
    const pinStr = (customer.pincode || '').toString().trim();
    if (!/^\d{6}$/.test(pinStr)) {
      return res.status(400).json({ error: 'Please enter a valid 6-digit Pincode.' });
    }

    if (!items || !Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({ error: 'Order must contain between 1 and 50 products.' });
    }

    // Basic IP Rate Limiting (Prevent bot spam/fake orders)
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const nowMs = Date.now();
    const limitWindow = 24 * 60 * 60 * 1000; // 24 hours
    if (orderRateLimits.size > 2000) orderRateLimits.clear();
    
    if (orderRateLimits.has(ip)) {
      const history = orderRateLimits.get(ip).filter(t => nowMs - t < limitWindow);
      if (history.length >= 10) {
        return res.status(429).json({ error: 'Daily order limit reached. Please contact support if you need assistance.' });
      }
      history.push(nowMs);
      orderRateLimits.set(ip, history);
    } else {
      orderRateLimits.set(ip, [nowMs]);
    }

    // ─── SECURITY: Server-side Price Verification & Anti-Tampering ───
    let serverCalculatedSubtotal = 0;
    const verifiedItems = [];

    for (const item of items) {
      const pId = item?.productId || item?.id;
      if (!pId) {
        return res.status(400).json({ error: 'Each order item must include a valid product ID.' });
      }

      const qty = Math.max(1, Math.min(50, parseInt(item.quantity, 10) || 1));
      const dbProduct = await getDoc('products', String(pId));

      // Strictly require an active catalog product with a valid DB price (zero client price fallback)
      if (!dbProduct || dbProduct.status === 'inactive' || isNaN(Number(dbProduct.price)) || Number(dbProduct.price) <= 0) {
        return res.status(400).json({ error: `Product "${item.productName || pId}" is unavailable or invalid.` });
      }

      const realPrice = Number(dbProduct.price);
      serverCalculatedSubtotal += realPrice * qty;

      verifiedItems.push({
        productId: String(pId),
        productName: String(dbProduct.name || 'Product').slice(0, 150),
        price: realPrice,
        quantity: qty,
        selectedSize: item.selectedSize ? String(item.selectedSize).slice(0, 20) : null,
        selectedColor: item.selectedColor ? String(item.selectedColor).slice(0, 30) : null,
        image: dbProduct.images?.[0] || dbProduct.image || null
      });
    }

    if (verifiedItems.length === 0 || serverCalculatedSubtotal <= 0) {
      return res.status(400).json({ error: 'Order must contain valid catalog products.' });
    }

    const verifiedSubtotal = serverCalculatedSubtotal;
    const verifiedDelivery = verifiedSubtotal >= 399 ? 0 : 90;

    // Validate promo code server-side against DB promos collection
    let verifiedDiscount = 0;
    const normalizedPromo = promoCode ? String(promoCode).trim().toUpperCase().slice(0, 20) : null;
    if (normalizedPromo) {
      const promos = await getCollection('promos');
      const matchedPromo = promos.find(
        p => p.code && p.code.toUpperCase() === normalizedPromo && p.status === 'active'
      );
      if (matchedPromo && Number(matchedPromo.discountPercent) > 0) {
        const pct = Math.min(100, Math.max(0, Number(matchedPromo.discountPercent)));
        verifiedDiscount = Math.round((verifiedSubtotal * pct) / 100);
      }
    }
    const verifiedTotal = Math.max(0, verifiedSubtotal + verifiedDelivery - verifiedDiscount);
    if (verifiedTotal <= 0) {
      return res.status(400).json({ error: 'Calculated order total must be greater than zero.' });
    }

    const sanitizedCustomer = {
      name: String(customer.name).trim().slice(0, 100),
      phone: phoneStr,
      email: customer.email ? String(customer.email).trim().toLowerCase().slice(0, 100) : '',
      address: String(customer.address).trim().slice(0, 300),
      city: String(customer.city || '').trim().slice(0, 100),
      state: String(customer.state || '').trim().slice(0, 100),
      pincode: pinStr
    };

    const now = new Date();
    const id = `ORD-${Date.now()}`;
    const orderData = {
      createdAt: now.toISOString(),
      date: now.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }),
      time: now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
      customer: sanitizedCustomer,
      items: verifiedItems,
      subtotal: verifiedSubtotal,
      discount: verifiedDiscount,
      delivery: verifiedDelivery,
      total: verifiedTotal,
      paymentMethod: paymentMethod === 'COD' ? 'COD' : (paymentMethod === 'UPI' ? 'UPI' : 'Razorpay'),
      paymentStatus: 'Pending',
      orderStatus: 'Pending',
      promoCode: normalizedPromo,
      notes: '',
      stockDecremented: false
    };

    const newOrder = await addDoc('orders', orderData, id);
    const updatedWithStock = await decrementOrderStock(newOrder);
    const accessKey = getOrderAccessKey(id);

    res.status(201).json({ ...updatedWithStock, accessKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST sync single order payment with Razorpay ────────────
router.post('/:id/sync-razorpay', authMiddleware, async (req, res) => {
  try {
    const order = await getDoc('orders', req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const synced = await checkAndSyncRazorpayPayment(order);
    res.json({ success: true, order: synced });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST sync all pending orders with Razorpay ──────────────
router.post('/sync-all-razorpay', authMiddleware, async (req, res) => {
  try {
    const orders = await getCollection('orders');
    const pendingWithRzp = orders.filter(o => o.paymentStatus !== 'Paid' && o.razorpayOrderId);
    const results = [];
    for (const o of pendingWithRzp) {
      const synced = await checkAndSyncRazorpayPayment(o);
      results.push({ id: o.id, paymentStatus: synced.paymentStatus });
    }
    res.json({ success: true, count: results.length, orders: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT update order (Admin, whitelisted fields) ───────────
router.put('/:id', authMiddleware, async (req, res) => {
  try {
    const existing = await getDoc('orders', req.params.id);
    if (!existing) return res.status(404).json({ error: 'Order not found' });

    const body = req.body || {};
    if (body.trackingUrl !== undefined && !isSafeHttpUrl(body.trackingUrl)) {
      return res.status(400).json({ error: 'Tracking URL must start with https:// or http://' });
    }

    const allowedUpdates = {};
    const scalarFields = [
      'orderStatus',
      'paymentStatus',
      'paymentMethod',
      'courierName',
      'trackingId',
      'trackingUrl',
      'notes',
      'utrNumber',
      'promoCode'
    ];
    for (const f of scalarFields) {
      if (body[f] !== undefined) {
        allowedUpdates[f] = body[f];
      }
    }
    if (body.customer && typeof body.customer === 'object') {
      allowedUpdates.customer = {
        ...existing.customer,
        name: body.customer.name !== undefined ? String(body.customer.name).slice(0, 100) : existing.customer?.name,
        phone: body.customer.phone !== undefined ? String(body.customer.phone).slice(0, 20) : existing.customer?.phone,
        email: body.customer.email !== undefined ? String(body.customer.email).slice(0, 100) : existing.customer?.email,
        address: body.customer.address !== undefined ? String(body.customer.address).slice(0, 300) : existing.customer?.address,
        city: body.customer.city !== undefined ? String(body.customer.city).slice(0, 100) : existing.customer?.city,
        state: body.customer.state !== undefined ? String(body.customer.state).slice(0, 100) : existing.customer?.state,
        pincode: body.customer.pincode !== undefined ? String(body.customer.pincode).slice(0, 12) : existing.customer?.pincode
      };
    }
    for (const numField of ['subtotal', 'discount', 'delivery', 'total']) {
      if (body[numField] !== undefined && Number.isFinite(Number(body[numField])) && Number(body[numField]) >= 0) {
        allowedUpdates[numField] = Number(body[numField]);
      }
    }

    const updated = await setDoc('orders', req.params.id, {
      ...existing,
      ...allowedUpdates,
      updatedAt: new Date().toISOString()
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── DELETE order ────────────────────────────────────────────
router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    await deleteDoc('orders', req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST bulk actions ───────────────────────────────────────
router.post('/bulk/action', authMiddleware, async (req, res) => {
  try {
    const { action, ids, status } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'No order IDs provided' });
    }

    if (action === 'delete') {
      if (req.admin?.role === 'staff') {
        return res.status(403).json({ error: 'Access denied: Staff members cannot delete orders' });
      }
      for (const id of ids) {
        await deleteDoc('orders', id);
      }
    } else if (action === 'updateStatus') {
      for (const id of ids) {
        const order = await getDoc('orders', id);
        if (order) {
          await setDoc('orders', id, { ...order, orderStatus: status });
        }
      }
    } else {
      return res.status(400).json({ error: 'Invalid action' });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET Excel export ────────────────────────────────────────
router.get('/export/excel', authMiddleware, async (req, res) => {
  try {
    const { paymentStatus } = req.query;
    let orders = await getCollection('orders');
    if (paymentStatus && paymentStatus !== 'all') {
      orders = orders.filter(o => o.paymentStatus === paymentStatus);
    } else if (paymentStatus === undefined) {
      orders = orders.filter(o => o.paymentStatus === 'Paid');
    }
    orders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const rows = orders.map(o => ({
      'Order ID': o.id,
      'Date': o.date,
      'Time': o.time,
      'Customer Name': o.customer?.name || '',
      'Phone': o.customer?.phone || '',
      'Email': o.customer?.email || '',
      'Address': o.customer?.address || '',
      'City': o.customer?.city || '',
      'Pincode': o.customer?.pincode || '',
      'Products': o.items?.map(i => `${i.productName} (x${i.quantity})`).join(', ') || '',
      'Quantity': o.items?.reduce((s, i) => s + i.quantity, 0) || 0,
      'Subtotal (₹)': o.subtotal || 0,
      'Discount (₹)': o.discount || 0,
      'Delivery (₹)': o.delivery || 0,
      'Total (₹)': o.total || 0,
      'Payment Method': o.paymentMethod || '',
      'Payment Status': o.paymentStatus || '',
      'Order Status': o.orderStatus || '',
      'Promo Code': o.promoCode || '',
      'Notes': o.notes || '',
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);

    // Style header row width
    ws['!cols'] = Object.keys(rows[0] || {}).map(k => ({ wch: Math.max(k.length + 2, 15) }));

    XLSX.utils.book_append_sheet(wb, ws, 'DN Shoppy Orders');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const filename = `DN_Shoppy_Orders_${new Date().toISOString().split('T')[0]}.xlsx`;

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST submit UTR for UPI payment verification (Admin only) ──
router.post('/:id/verify-utr', authMiddleware, async (req, res) => {
  try {
    const { utrNumber, paymentScreenshot } = req.body;
    
    if (utrNumber && (!/^\d{12}$/.test(utrNumber))) {
      return res.status(400).json({ error: 'If provided, UTR must be exactly 12 digits' });
    }
    
    if (!paymentScreenshot || !isSafeHttpUrl(paymentScreenshot)) {
      return res.status(400).json({ error: 'Valid payment screenshot URL is required' });
    }

    const order = await getDoc('orders', req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.paymentStatus === 'Paid') {
      return res.status(400).json({ error: 'Order already marked as paid' });
    }

    const updated = await setDoc('orders', req.params.id, {
      ...order,
      utrNumber: utrNumber,
      paymentScreenshot: paymentScreenshot,
      paymentMethod: 'UPI',
      paymentStatus: 'Pending Verification',
      orderStatus: order.orderStatus === 'Pending' ? 'Processing' : order.orderStatus
    });

    res.json({ success: true, order: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST create Razorpay order for an existing order ─────────
router.post('/:id/razorpay-order', paymentLimiter, async (req, res) => {
  try {
    const order = await getDoc('orders', req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.paymentStatus === 'Paid') {
      return res.status(400).json({ error: 'Order is already marked as paid' });
    }

    const { razorpay, keyId } = await getRazorpayInstance();
    const amountPaise = Math.round(Number(order.total) * 100);

    if (isNaN(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: 'Invalid order total' });
    }

    const options = {
      amount: amountPaise,
      currency: 'INR',
      receipt: String(order.id).slice(0, 40),
      notes: {
        orderId: String(order.id),
        customerName: String(order.customer?.name || ''),
        customerPhone: String(order.customer?.phone || '')
      }
    };

    const rzpOrder = await razorpay.orders.create(options);

    await setDoc('orders', req.params.id, {
      ...order,
      razorpayOrderId: rzpOrder.id
    });

    res.json({
      success: true,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      keyId: keyId,
      orderId: order.id
    });
  } catch (err) {
    console.error('Error creating Razorpay order:', err);
    res.status(500).json({ error: err.message || 'Failed to create Razorpay order' });
  }
});

// ─── POST verify Razorpay payment ────────────────────────────
router.post('/:id/verify-razorpay', paymentLimiter, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing Razorpay payment verification details' });
    }

    const order = await getDoc('orders', req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.paymentStatus === 'Paid') {
      return res.status(400).json({ error: 'Order is already marked as paid' });
    }

    // Bind verification strictly to the Razorpay order ID created for this specific order
    if (!order.razorpayOrderId || String(razorpay_order_id).trim() !== String(order.razorpayOrderId).trim()) {
      return res.status(400).json({ error: 'Payment verification failed: Order ID mismatch' });
    }

    const { keySecret } = await getRazorpayConfig();
    if (!keySecret) {
      return res.status(500).json({ error: 'Razorpay secret is not configured' });
    }

    // Verify HMAC-SHA256 signature using timing-safe comparison
    const body = `${String(razorpay_order_id).trim()}|${String(razorpay_payment_id).trim()}`;
    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(body)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSignature, 'utf8');
    const providedBuf = Buffer.from(String(razorpay_signature).trim(), 'utf8');

    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      return res.status(400).json({ error: 'Payment verification failed: Invalid signature' });
    }

    // Mark as Paid & ensure stock is decremented once
    const updated = await setDoc('orders', req.params.id, {
      ...order,
      paymentMethod: 'Razorpay',
      paymentStatus: 'Paid',
      razorpayPaymentId: String(razorpay_payment_id).trim(),
      razorpayOrderId: order.razorpayOrderId,
      orderStatus: order.orderStatus === 'Pending' ? 'Processing' : order.orderStatus,
      paidAt: new Date().toISOString()
    });
    const finalOrder = await decrementOrderStock(updated);

    res.json({ success: true, order: finalOrder, accessKey: getOrderAccessKey(finalOrder.id) });
  } catch (err) {
    console.error('Error verifying Razorpay payment:', err);
    res.status(500).json({ error: err.message || 'Payment verification failed' });
  }
});

module.exports = router;
