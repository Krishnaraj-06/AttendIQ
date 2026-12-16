function createRateLimiter({ windowMs = 60000, maxAttempts = 5 } = {}) {
  const attemptsMap = new Map();

  function checkRateLimit(studentId, sessionId, res) {
    const now = Date.now();
    const limitKey = `${studentId}-${sessionId}`;
    const attempts = attemptsMap.get(limitKey) || { count: 0, lastAttempt: 0 };

    if (now - attempts.lastAttempt > windowMs) {
      attempts.count = 0;
    }

    attempts.count += 1;
    attempts.lastAttempt = now;
    attemptsMap.set(limitKey, attempts);

    if (attempts.count > maxAttempts) {
      res.status(429).json({
        error: 'Too many attendance attempts. Please wait before trying again.',
        retryAfter: Math.ceil(windowMs / 1000)
      });
      return false;
    }

    return true;
  }

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, data] of attemptsMap.entries()) {
      if (now - data.lastAttempt > windowMs * 2) {
        attemptsMap.delete(key);
      }
    }
  }, windowMs);

  // Allow Node processes/tests to exit naturally if cleanup isn't explicitly stopped
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  function stopCleanup() {
    clearInterval(cleanupTimer);
    attemptsMap.clear();
  }

  return { checkRateLimit, stopCleanup };
}

module.exports = { createRateLimiter };
