const jwt = require('jsonwebtoken');

function createAuthMiddleware(jwtSecret) {
  function authenticateToken(req, res, next) {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({ error: 'Access token required' });
    }

    jwt.verify(token, jwtSecret, (err, user) => {
      if (err) {
        return res.status(403).json({ error: 'Invalid or expired token' });
      }
      req.user = user;
      return next();
    });
  }

  function requireFaculty(req, res, next) {
    if (!req.user || req.user.type !== 'faculty') {
      return res.status(403).json({ error: 'Faculty access required' });
    }
    return next();
  }

  function authorizeOwnResource(req, res, next) {
    const requestedFacultyId = req.params.facultyId || req.body.facultyId;
    if (requestedFacultyId && requestedFacultyId !== req.user.userId) {
      return res.status(403).json({ error: 'Access denied: You can only access your own data' });
    }
    return next();
  }

  return { authenticateToken, requireFaculty, authorizeOwnResource };
}

module.exports = { createAuthMiddleware };
