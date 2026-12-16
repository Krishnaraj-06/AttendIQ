require('dotenv').config();

const { createApp } = require('./src/app');

const PORT = process.env.PORT || 5000;
const instance = createApp({ port: PORT });

async function start() {
  await instance.readyPromise;

  const shouldSeed =
    process.env.SEED_DEMO_USERS === 'true' ||
    (process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO_USERS !== 'false');

  if (shouldSeed) {
    await instance.seedDefaultUsers();
  }

  instance.server.listen(PORT, '0.0.0.0', () => {
    console.log(`AttendIQ server listening on port ${PORT}`);
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start AttendIQ server:', err);
    process.exit(1);
  });
}

module.exports = instance;
