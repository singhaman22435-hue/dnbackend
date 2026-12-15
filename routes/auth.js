const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {
  JWT_SECRET,
  authMiddleware,
  setBootstrapAdminResolver,
  resolveActiveAdmin,
  invalidateAdminCache
} = require('../middleware/auth');
const { getDoc, setDoc, getCollection } = require('../middleware/db');

// Optional bootstrap admin ONLY when configured explicitly via environment variables
const getEnvBootstrapAdmin = () => {
  const username = (process.env.ADMIN_USERNAME || '').trim();
  const passwordHash = (process.env.ADMIN_PASSWORD_HASH || '').trim();
  const plainPassword = (process.env.ADMIN_PASSWORD || '').trim();
  if (!username || (!passwordHash && !plainPassword)) return null;

  return {
    id: 'admin_001',
    username,
    passwordHash: passwordHash || bcrypt.hashSync(plainPassword, 10),
    name: 'DN Shoppy Super Admin',
    role: 'super_admin',
    tokenVersion: 0
  };
};

setBootstrapAdminResolver((id) => (id === 'admin_001' ? getEnvBootstrapAdmin() : null));

// Helper to get all admins from DB (and env bootstrap fallback only if provided)
const getAllAdmins = async () => {
  const envAdmin = getEnvBootstrapAdmin();
  try {
    const dbAdmins = await getCollection('admins');
    if (envAdmin && !dbAdmins.find(a => a.id === 'admin_001')) {
      dbAdmins.push(envAdmin);
    }
    return dbAdmins;
  } catch (err) {
    console.error("Error fetching admins from DB:", err);
    return envAdmin ? [envAdmin] : [];
  }
};

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password)
      return res.status(400).json({ error: 'Username and password required' });

    const admins = await getAllAdmins();
    const adminUser = admins.find(a => (a.username || '').toLowerCase().trim() === (username || '').toLowerCase().trim());

    if (!adminUser)
      return res.status(401).json({ error: 'Invalid credentials' });

    const match = await bcrypt.compare(password, adminUser.passwordHash);
    if (!match)
      return res.status(401).json({ error: 'Invalid credentials' });

    const tokenVersion = Number(adminUser.tokenVersion || 0);
    const token = jwt.sign(
      { 
        id: adminUser.id, 
        username: adminUser.username, 
        role: adminUser.role,
        permissions: adminUser.permissions || [],
        tokenVersion
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.cookie('dn_admin_token', token, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 24 * 60 * 60 * 1000 // 24 hours
    });

    res.json({
      token, // Kept for backwards compatibility just in case
      admin: { 
        id: adminUser.id, 
        username: adminUser.username, 
        name: adminUser.name, 
        role: adminUser.role,
        permissions: adminUser.permissions || []
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  res.clearCookie('dn_admin_token', {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
  });
  res.json({ success: true, message: 'Logged out successfully' });
});

// POST /api/auth/verify
router.post('/verify', async (req, res) => {
  const authHeader = req.headers.authorization;
  const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const token = bearer || req.cookies?.dn_admin_token;
  if (!token) return res.status(401).json({ valid: false });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!['super_admin', 'admin', 'staff'].includes(decoded.role)) {
      return res.status(401).json({ valid: false });
    }
    const activeAdmin = await resolveActiveAdmin(decoded.id);
    if (!activeAdmin || activeAdmin.disabled === true) {
      return res.status(401).json({ valid: false });
    }
    if (Number(activeAdmin.tokenVersion || 0) !== Number(decoded.tokenVersion || 0)) {
      return res.status(401).json({ valid: false });
    }
    res.json({
      valid: true,
      admin: {
        id: activeAdmin.id,
        username: activeAdmin.username,
        name: activeAdmin.name,
        role: activeAdmin.role,
        permissions: activeAdmin.permissions || []
      }
    });
  } catch {
    res.status(401).json({ valid: false });
  }
});

// POST /api/auth/change-password
router.post('/change-password', authMiddleware, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword || String(newPassword).length < 8 || String(newPassword).length > 128) {
      return res.status(400).json({ error: 'New password must be between 8 and 128 characters long' });
    }
    if (String(currentPassword) === String(newPassword)) {
      return res.status(400).json({ error: 'New password must be different from your current password' });
    }
    // Allow any admin to change their OWN password
    const adminId = req.user.id;
    const admins = await getAllAdmins();
    const adminUser = admins.find(a => a.id === adminId);
    
    if (!adminUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    const match = await bcrypt.compare(currentPassword, adminUser.passwordHash);
    
    if (!match) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const nextTokenVersion = Number(adminUser.tokenVersion || 0) + 1;
    const newHash = await bcrypt.hash(newPassword, 10);
    const updatedAdmin = {
      ...adminUser,
      passwordHash: newHash,
      tokenVersion: nextTokenVersion
    };
    
    await setDoc('admins', adminUser.id, updatedAdmin);
    invalidateAdminCache(adminUser.id);

    const refreshedToken = jwt.sign(
      {
        id: updatedAdmin.id,
        username: updatedAdmin.username,
        role: updatedAdmin.role,
        permissions: updatedAdmin.permissions || [],
        tokenVersion: nextTokenVersion
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.cookie('dn_admin_token', refreshedToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 24 * 60 * 60 * 1000
    });
    
    res.json({ success: true, message: 'Password updated successfully', token: refreshedToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
