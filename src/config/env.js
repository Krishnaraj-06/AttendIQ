const crypto = require('crypto');

function parseAllowedOrigins(rawOrigins = process.env.ALLOWED_ORIGINS || '') {
  return rawOrigins
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function resolveJwtSecret(overrideSecret) {
  if (overrideSecret) {
    return overrideSecret;
  }

  const configured = process.env.JWT_SECRET;
  const isWeak = !configured || configured === 'your-secret-key' || configured === 'your-super-secret-jwt-key-here';

  if (isWeak) {
    if (process.env.NODE_ENV === 'production') {
      console.error('SECURITY ERROR: JWT_SECRET must be configured with a strong value in production.');
      process.exit(1);
    }
    // Generate an ephemeral secret for local dev/test so tokens stay signed without hardcoded literals
    return crypto.randomBytes(32).toString('hex');
  }

  return configured;
}

function createCorsOptions(isProduction = process.env.NODE_ENV === 'production') {
  const configuredOrigins = parseAllowedOrigins();

  return {
    origin(origin, callback) {
      if (!isProduction) {
        return callback(null, true);
      }

      if (!origin || configuredOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    exposedHeaders: ['Content-Length'],
    maxAge: 600,
    optionsSuccessStatus: 204
  };
}

module.exports = {
  parseAllowedOrigins,
  resolveJwtSecret,
  createCorsOptions
};
