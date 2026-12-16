const test = require('node:test');
const assert = require('node:assert/strict');

const { calculateDistance } = require('../src/utils/geo');
const { createRateLimiter } = require('../src/utils/rateLimiter');
const { escapeHtml } = require('../src/utils/html');
const { parseAllowedOrigins } = require('../src/config/env');

test('calculateDistance returns 0 for identical coordinates and accurate meter distance', () => {
  assert.equal(calculateDistance(18.5204, 73.8567, 18.5204, 73.8567), 0);
  // ~111.19 km per degree of latitude
  const dist = calculateDistance(18.0, 73.0, 19.0, 73.0);
  assert.ok(dist > 111000 && dist < 111400, `Expected ~111.2km, got ${dist}`);
});

test('rate limiter blocks after maxAttempts within window', () => {
  const limiter = createRateLimiter({ windowMs: 10000, maxAttempts: 3 });
  const mockRes = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };

  assert.equal(limiter.checkRateLimit('STU001', 'SESS1', mockRes), true);
  assert.equal(limiter.checkRateLimit('STU001', 'SESS1', mockRes), true);
  assert.equal(limiter.checkRateLimit('STU001', 'SESS1', mockRes), true);
  assert.equal(limiter.checkRateLimit('STU001', 'SESS1', mockRes), false);
  assert.equal(mockRes.statusCode, 429);
  assert.match(mockRes.body.error, /Too many attendance attempts/);

  limiter.stopCleanup();
});

test('escapeHtml neutralizes XSS characters', () => {
  assert.equal(
    escapeHtml('<script>alert("xss")</script>'),
    '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
  );
});

test('parseAllowedOrigins trims and drops empty entries', () => {
  assert.deepEqual(
    parseAllowedOrigins(' https://a.com , , https://b.com '),
    ['https://a.com', 'https://b.com']
  );
});
