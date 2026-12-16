const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

function createAuthRouter({ db, jwtSecret }) {
  const router = express.Router();

  router.post('/api/student/login', (req, res) => {
    const { studentId, email, password } = req.body || {};
    const loginField = studentId || email;

    if (!loginField || !password) {
      return res.status(400).json({ error: 'Student ID/email and password are required' });
    }

    const query = loginField.includes('@')
      ? 'SELECT * FROM students WHERE email = ?'
      : 'SELECT * FROM students WHERE student_id = ?';

    db.get(query, [loginField], (err, student) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!student) return res.status(401).json({ error: 'Invalid credentials' });

      bcrypt.compare(password, student.password_hash, (bcryptErr, isValid) => {
        if (bcryptErr) return res.status(500).json({ error: 'Authentication error' });
        if (!isValid) return res.status(401).json({ error: 'Invalid credentials' });

        const token = jwt.sign(
          { userId: student.student_id, type: 'student' },
          jwtSecret,
          { expiresIn: '30d' }
        );

        return res.json({
          success: true,
          token,
          student: {
            id: student.student_id,
            name: student.name,
            email: student.email
          }
        });
      });
    });
  });

  router.post('/api/faculty/login', (req, res) => {
    const { facultyId, email, password } = req.body || {};
    const loginField = facultyId || email;

    if (!loginField || !password) {
      return res.status(400).json({ error: 'Faculty ID/email and password are required' });
    }

    const query = loginField.includes('@')
      ? 'SELECT * FROM faculty WHERE email = ?'
      : 'SELECT * FROM faculty WHERE faculty_id = ?';

    db.get(query, [loginField], (err, faculty) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!faculty) return res.status(401).json({ error: 'Invalid credentials' });

      bcrypt.compare(password, faculty.password_hash, (bcryptErr, isValid) => {
        if (bcryptErr) return res.status(500).json({ error: 'Authentication error' });
        if (!isValid) return res.status(401).json({ error: 'Invalid credentials' });

        const token = jwt.sign(
          { userId: faculty.faculty_id, type: 'faculty' },
          jwtSecret,
          { expiresIn: '30d' }
        );

        return res.json({
          success: true,
          token,
          faculty: {
            id: faculty.faculty_id,
            name: faculty.name,
            email: faculty.email
          }
        });
      });
    });
  });

  router.post('/api/refresh-token', (req, res) => {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({ error: 'Access token required' });
    }

    try {
      const decoded = jwt.verify(token, jwtSecret, { ignoreExpiration: true });
      const newToken = jwt.sign(
        { userId: decoded.userId, type: decoded.type },
        jwtSecret,
        { expiresIn: '30d' }
      );
      return res.json({
        success: true,
        token: newToken,
        message: 'Token refreshed successfully'
      });
    } catch {
      return res.status(403).json({ error: 'Invalid token' });
    }
  });

  return router;
}

module.exports = { createAuthRouter };
