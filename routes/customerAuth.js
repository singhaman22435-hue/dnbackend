const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const db = require('../middleware/db');
const { JWT_SECRET, customerAuthMiddleware } = require('../middleware/auth');

const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// Helper to sanitize user object before sending to client
const sanitizeUser = (user) => {
  const { passwordHash, ...safeUser } = user;
  return safeUser;
};

// Safe string sanitizer
const cleanStr = (val) => typeof val === 'string' ? val.trim().replace(/[<>]/g, '') : val;

// POST /api/customerAuth/register
router.post('/register', async (req, res) => {
  try {
    const { name, phone, password } = req.body;
    
    if (!name || !phone || !password) {
      return res.status(400).json({ error: 'Name, phone number, and password are required' });
    }

    const cleanPhone = String(phone).trim().replace(/[^0-9+]/g, '');
    const cleanName = cleanStr(name);

    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    if (!cleanPhone || cleanPhone.length < 10) {
      return res.status(400).json({ error: 'Please enter a valid phone number' });
    }

    // Check if user exists (using phone as the ID for customers collection)
    const existingUser = await db.getDoc('customers', cleanPhone);
    if (existingUser) {
      return res.status(409).json({ error: 'Phone number is already registered' });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const newUser = {
      id: cleanPhone,
      name: cleanName,
      phone: cleanPhone,
      passwordHash,
      createdAt: new Date().toISOString(),
      role: 'customer'
    };

    // Save to DB
    await db.setDoc('customers', newUser.id, newUser);

    // Generate JWT
    const token = jwt.sign(
      { id: newUser.id, phone: newUser.phone, role: 'customer' },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.cookie('dn_customer_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
    });

    res.status(201).json({
      token, // Kept for backwards compatibility
      user: sanitizeUser(newUser)
    });

  } catch (err) {
    console.error('Registration Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/customerAuth/login
router.post('/login', async (req, res) => {
  try {
    const { phone, password } = req.body;

    if (!phone || !password) {
      return res.status(400).json({ error: 'Phone number and password are required' });
    }

    const cleanPhone = String(phone).trim().replace(/[^0-9+]/g, '');

    // Find user
    const user = await db.getDoc('customers', cleanPhone);
    if (!user) {
      return res.status(401).json({ error: 'Invalid phone number or password' });
    }

    // Compare passwords
    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: 'Invalid phone number or password' });
    }

    // Generate JWT
    const token = jwt.sign(
      { id: user.id, phone: user.phone, role: 'customer' },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.cookie('dn_customer_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
    });

    res.json({
      token, // Kept for backwards compatibility
      user: sanitizeUser(user)
    });

  } catch (err) {
    console.error('Login Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/customerAuth/logout
router.post('/logout', (req, res) => {
  res.clearCookie('dn_customer_token', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
  });
  res.json({ success: true, message: 'Logged out successfully' });
});

// POST /api/customerAuth/verify
router.post('/verify', async (req, res) => {
  const token = req.cookies?.dn_customer_token || req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ valid: false });
  
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.role !== 'customer') {
      return res.status(401).json({ valid: false });
    }

    const user = await db.getDoc('customers', decoded.id);
    if (!user) return res.status(401).json({ valid: false });

    res.json({ valid: true, user: sanitizeUser(user) });
  } catch (err) {
    res.status(401).json({ valid: false });
  }
});

// POST /api/customerAuth/google
router.post('/google', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Google token required' });
    if (!googleClient || !GOOGLE_CLIENT_ID) {
      return res.status(503).json({ error: 'Google sign-in is not configured on the server' });
    }

    // Verify token strictly with Google
    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken: token,
        audience: GOOGLE_CLIENT_ID
      });
      payload = ticket.getPayload();
    } catch (err) {
      console.error('Google Verify Failed:', err.message);
      return res.status(401).json({ error: 'Invalid Google authentication token' });
    }

    if (!payload?.email || payload.email_verified === false) {
      return res.status(401).json({ error: 'Verified Google email address is required' });
    }

    const email = payload.email.toLowerCase();
    const name = payload.name;

    // Find or create user
    let user = await db.getDoc('customers', email);
    if (!user) {
      // Create new user (no passwordHash since they log in with Google)
      user = {
        id: email,
        name: cleanStr(name),
        email,
        createdAt: new Date().toISOString(),
        role: 'customer',
        authProvider: 'google',
        avatar: payload.picture
      };
      await db.setDoc('customers', email, user);
    }

    // Generate JWT
    const sessionToken = jwt.sign(
      { id: user.id, email: user.email, role: 'customer' },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.cookie('dn_customer_token', sessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000
    });

    res.json({
      token: sessionToken,
      user: sanitizeUser(user)
    });
  } catch (err) {
    console.error('Google Login Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/customerAuth/profile
router.put('/profile', customerAuthMiddleware, async (req, res) => {
  try {
    const { phone, address, city, state, pincode } = req.body;
    const userId = req.user.id;
    
    let user = await db.getDoc('customers', userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update fields with sanitization
    user = {
      ...user,
      phone: phone !== undefined ? cleanStr(phone) : user.phone,
      address: address !== undefined ? cleanStr(address) : user.address,
      city: city !== undefined ? cleanStr(city) : user.city,
      state: state !== undefined ? cleanStr(state) : user.state,
      pincode: pincode !== undefined ? cleanStr(pincode) : user.pincode
    };

    await db.setDoc('customers', userId, user);

    res.json({ message: 'Profile updated successfully', user: sanitizeUser(user) });
  } catch (err) {
    console.error('Profile Update Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
