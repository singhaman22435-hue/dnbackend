const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { setDoc } = require('./middleware/db');

async function main() {
  const keyId = (process.argv[2] || process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.argv[3] || process.env.RAZORPAY_KEY_SECRET || '').trim();

  if (!keyId || !keySecret) {
    console.error('❌ Provide RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET via environment variables or CLI arguments.');
    process.exit(1);
  }

  await setDoc('settings', 'razorpay', {
    keyId,
    keySecret,
    updatedAt: new Date().toISOString()
  });

  console.log('✅ Razorpay keys configured successfully in DB!');
  setTimeout(() => process.exit(0), 1000);
}

main();
