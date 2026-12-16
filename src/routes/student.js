const express = require('express');
const path = require('path');
const { calculateDistance } = require('../utils/geo');

function requireStudent(req, res, next) {
  if (!req.user || req.user.type !== 'student') {
    return res.status(403).json({ error: 'Student access required' });
  }
  return next();
}

function createStudentRouter({ db, io, activeQRCodes, checkRateLimit, authenticateToken, imageUpload }) {
  const router = express.Router();

  router.post('/api/student/register-face', authenticateToken, requireStudent, (req, res) => {
    const studentId = req.user.userId;
    const { descriptor } = req.body || {};
    if (!Array.isArray(descriptor) || descriptor.length < 32) {
      return res.status(400).json({ error: 'Valid face descriptor array is required' });
    }

    const descriptorJson = JSON.stringify(descriptor);
    db.get('SELECT 1 FROM profile_photos WHERE student_id = ?', [studentId], (err, row) => {
      if (err) return res.status(500).json({ error: 'Database error' });

      if (row) {
        db.run(
          'UPDATE profile_photos SET face_descriptor = ?, uploaded_at = CURRENT_TIMESTAMP WHERE student_id = ?',
          [descriptorJson, studentId],
          (updateErr) => {
            if (updateErr) return res.status(500).json({ error: 'Failed to save face descriptor' });
            return res.json({ success: true, message: 'Face registered successfully' });
          }
        );
      } else {
        db.run(
          'INSERT INTO profile_photos (student_id, photo_path, face_descriptor) VALUES (?, ?, ?)',
          [studentId, 'descriptor-only', descriptorJson],
          (insertErr) => {
            if (insertErr) return res.status(500).json({ error: 'Failed to save face descriptor' });
            return res.json({ success: true, message: 'Face registered successfully' });
          }
        );
      }
    });
  });

  router.get('/api/student/face-descriptor', authenticateToken, requireStudent, (req, res) => {
    db.get('SELECT face_descriptor FROM profile_photos WHERE student_id = ?', [req.user.userId], (err, row) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!row || !row.face_descriptor) {
        return res.json({ success: true, registered: false, descriptor: null });
      }
      try {
        return res.json({ success: true, registered: true, descriptor: JSON.parse(row.face_descriptor) });
      } catch {
        return res.json({ success: true, registered: false, descriptor: null });
      }
    });
  });

  router.delete('/api/student/clear-face', authenticateToken, requireStudent, (req, res) => {
    db.run(
      'UPDATE profile_photos SET face_descriptor = NULL WHERE student_id = ?',
      [req.user.userId],
      (err) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        return res.json({ success: true, message: 'Face data cleared successfully' });
      }
    );
  });

  router.post('/api/student/mark-attendance', authenticateToken, (req, res) => {
    const { sessionId, location, faceVerified, faceDistance } = req.body || {};
    const studentUserId = req.user.userId;
    const serverTimestamp = new Date().toISOString();

    if (!sessionId) {
      return res.status(400).json({ error: 'Session ID is required' });
    }
    if (req.user.type !== 'student') {
      return res.status(403).json({ error: 'Only students can mark attendance' });
    }
    if (!checkRateLimit(studentUserId, sessionId, res)) {
      return;
    }

    const session = activeQRCodes.get(sessionId);
    if (!session) {
      return res.status(400).json({ error: 'Invalid or expired QR code' });
    }
    if (new Date() > session.expiresAt) {
      activeQRCodes.delete(sessionId);
      return res.status(400).json({ error: 'QR code has expired (10 minutes limit)' });
    }

    const FACE_DISTANCE_THRESHOLD = 0.45;
    if (typeof faceVerified !== 'boolean' || !faceVerified) {
      return res.status(403).json({
        error: typeof faceVerified === 'boolean'
          ? 'Face verification failed or not completed'
          : 'Face verification required'
      });
    }
    if (typeof faceDistance === 'number' && !(faceDistance <= FACE_DISTANCE_THRESHOLD)) {
      return res.status(403).json({ error: 'Face match below required threshold' });
    }

    if (!location || typeof location.latitude !== 'number' || typeof location.longitude !== 'number') {
      return res.status(403).json({
        error: 'Location access is required to mark attendance.',
        code: 'LOCATION_REQUIRED'
      });
    }
    if (Math.abs(location.latitude) > 90 || Math.abs(location.longitude) > 180) {
      return res.status(400).json({
        error: 'Invalid location coordinates received.',
        code: 'INVALID_COORDINATES'
      });
    }

    if (session.geoRequired) {
      const centerLat = session.location?.latitude ?? session.latitude;
      const centerLon = session.location?.longitude ?? session.longitude;
      const requiredRadius = session.location?.maxDistance || session.radius_meters || 100;

      if (centerLat != null && centerLon != null) {
        const distance = calculateDistance(
          parseFloat(centerLat),
          parseFloat(centerLon),
          parseFloat(location.latitude),
          parseFloat(location.longitude)
        );

        if (distance > requiredRadius) {
          const overage = Math.round(distance - requiredRadius);
          return res.status(403).json({
            error: `You're ${Math.round(distance)}m from the classroom (limit: ${requiredRadius}m). Please move ${overage}m closer to mark attendance.`,
            code: 'OUTSIDE_CLASSROOM_RADIUS',
            distance: Math.round(distance),
            requiredRadius,
            overage
          });
        }
      }
    }

    db.get('SELECT * FROM students WHERE student_id = ?', [studentUserId], (err, student) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!student) return res.status(404).json({ error: 'Student not found' });

      db.get(
        'SELECT status, timestamp FROM attendance WHERE session_id = ? AND student_id = ?',
        [sessionId, student.student_id],
        (checkErr, existing) => {
          if (checkErr) return res.status(500).json({ error: 'Database error during check' });

          if (existing) {
            return res.json({
              success: true,
              alreadyMarked: true,
              message: 'Attendance already recorded',
              studentName: student.name,
              subject: session.subject,
              status: existing.status,
              timestamp: existing.timestamp,
              sessionId
            });
          }

          const scanTime = new Date();
          const sessionStart = new Date(session.expiresAt.getTime() - 2 * 60 * 1000);
          const timeDiff = (scanTime - sessionStart) / 1000;
          const status = timeDiff <= 60 ? 'present' : 'late';
          const locationText = `${location.latitude.toFixed(6)},${location.longitude.toFixed(6)}`;

          db.run(
            'INSERT OR REPLACE INTO attendance (session_id, student_id, status, timestamp, marked_at, location) VALUES (?, ?, ?, ?, ?, ?)',
            [sessionId, student.student_id, status, serverTimestamp, serverTimestamp, locationText],
            (insertErr) => {
              if (insertErr) return res.status(500).json({ error: 'Failed to record attendance' });

              res.json({
                success: true,
                message: 'Attendance marked successfully',
                studentName: student.name,
                subject: session.subject,
                status,
                timestamp: serverTimestamp,
                sessionId
              });

              const realTimeData = {
                sessionId,
                studentId: student.student_id,
                studentName: student.name,
                studentEmail: student.email,
                subject: session.subject,
                status,
                timestamp: serverTimestamp,
                location,
                scanTime: new Date().toLocaleTimeString(),
                timeDifference: timeDiff
              };

              io.emit('attendance_marked', realTimeData);
              io.to(`faculty_${session.facultyId}`).emit('attendance_update', realTimeData);
              io.to(`student_${student.student_id}`).emit('attendance-updated', {
                sessionId,
                studentId: student.student_id,
                subject: session.subject,
                status,
                timestamp: serverTimestamp,
                message: `Attendance marked successfully for ${session.subject}`
              });
            }
          );
        }
      );
    });
  });

  router.get('/api/student/profile', authenticateToken, requireStudent, (req, res) => {
    db.get(
      'SELECT student_id, name, email, created_at FROM students WHERE student_id = ?',
      [req.user.userId],
      (err, student) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        if (!student) return res.status(404).json({ error: 'Student not found' });
        return res.json({
          success: true,
          profile: {
            studentId: student.student_id,
            name: student.name,
            email: student.email,
            joinedDate: student.created_at
          }
        });
      }
    );
  });

  router.get('/api/student/courses', authenticateToken, requireStudent, (req, res) => {
    const query = `
      SELECT ss.subject, f.name as faculty_name, f.faculty_id, ss.created_at as assigned_date
      FROM student_subjects ss
      JOIN faculty f ON ss.faculty_id = f.faculty_id
      WHERE ss.student_id = ?
      ORDER BY ss.subject ASC
    `;
    db.all(query, [req.user.userId], (err, courses) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      return res.json({ success: true, courses: courses || [] });
    });
  });

  router.get('/api/student/attendance-history', authenticateToken, requireStudent, (req, res) => {
    const query = `
      SELECT a.session_id, s.subject, COALESCE(s.classroom, s.room) as room, f.name as faculty_name,
             a.status, a.timestamp, s.created_at as session_date
      FROM attendance a
      JOIN sessions s ON a.session_id = s.session_id
      JOIN faculty f ON s.faculty_id = f.faculty_id
      WHERE a.student_id = ?
      ORDER BY a.timestamp DESC
    `;
    db.all(query, [req.user.userId], (err, history) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      const rows = history || [];
      const totalSessions = rows.length;
      const presentCount = rows.filter((h) => h.status === 'present').length;
      const lateCount = rows.filter((h) => h.status === 'late').length;
      const attendanceRate = totalSessions > 0 ? Math.round((presentCount / totalSessions) * 100) : 0;

      let currentStreak = 0;
      const sorted = [...rows].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      for (const record of sorted) {
        if (record.status === 'present') currentStreak += 1;
        else break;
      }

      return res.json({
        success: true,
        history: rows,
        stats: { totalSessions, presentCount, lateCount, attendanceRate, currentStreak }
      });
    });
  });

  router.post(
    '/api/student/upload-profile-photo',
    authenticateToken,
    requireStudent,
    imageUpload.single('profilePhoto'),
    (req, res) => {
      if (!req.file) return res.status(400).json({ error: 'Profile photo is required' });
      const studentId = req.user.userId;
      const photoPath = req.file.path;

      db.get('SELECT * FROM profile_photos WHERE student_id = ?', [studentId], (err, existing) => {
        if (err) return res.status(500).json({ error: 'Database error' });

        const sql = existing
          ? 'UPDATE profile_photos SET photo_path = ?, uploaded_at = CURRENT_TIMESTAMP WHERE student_id = ?'
          : 'INSERT INTO profile_photos (photo_path, student_id) VALUES (?, ?)';

        db.run(sql, [photoPath, studentId], (saveErr) => {
          if (saveErr) return res.status(500).json({ error: 'Failed to save profile photo' });
          return res.json({
            success: true,
            message: existing ? 'Profile photo updated successfully' : 'Profile photo uploaded successfully',
            photoPath,
            photoUrl: `/api/student/profile-photo/${studentId}`,
            studentId
          });
        });
      });
    }
  );

  router.get('/api/student/profile-photo', authenticateToken, requireStudent, (req, res) => {
    const studentId = req.user.userId;
    db.get('SELECT photo_path FROM profile_photos WHERE student_id = ?', [studentId], (err, photo) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!photo) return res.json({ success: false, message: 'No profile photo uploaded' });
      return res.json({
        success: true,
        photoUrl: `/api/student/profile-photo/${studentId}`,
        message: 'Profile photo found'
      });
    });
  });

  router.get('/api/student/profile-photo/:studentId', (req, res) => {
    db.get('SELECT photo_path FROM profile_photos WHERE student_id = ?', [req.params.studentId], (err, photo) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!photo) return res.status(404).json({ error: 'Profile photo not found' });
      return res.sendFile(path.resolve(photo.photo_path), (sendErr) => {
        if (sendErr && !res.headersSent) {
          res.status(404).json({ error: 'Profile photo file missing' });
        }
      });
    });
  });

  router.post('/api/student/leave-request', authenticateToken, requireStudent, (req, res) => {
    const { facultyId, subject, leaveDate, reasonCategory, reasonText } = req.body || {};
    if (!facultyId || !subject || !leaveDate || !reasonCategory || !reasonText) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    db.run(
      'INSERT INTO leave_requests (student_id, faculty_id, subject, leave_date, reason_category, reason_text) VALUES (?, ?, ?, ?, ?, ?)',
      [req.user.userId, facultyId, subject, leaveDate, reasonCategory, reasonText],
      function (err) {
        if (err) return res.status(500).json({ error: 'Failed to submit leave request' });
        return res.json({
          success: true,
          message: 'Leave request submitted successfully',
          requestId: this.lastID
        });
      }
    );
  });

  router.get('/api/student/leave-requests', authenticateToken, requireStudent, (req, res) => {
    const query = `
      SELECT lr.*, f.name as faculty_name
      FROM leave_requests lr
      JOIN faculty f ON lr.faculty_id = f.faculty_id
      WHERE lr.student_id = ?
      ORDER BY lr.created_at DESC
    `;
    db.all(query, [req.user.userId], (err, requests) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      return res.json({ success: true, requests: requests || [] });
    });
  });

  return router;
}

module.exports = { createStudentRouter };
