const express = require('express');
const fs = require('fs');
const os = require('os');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const XLSX = require('xlsx');
const { v4: uuidv4 } = require('uuid');
const { Parser } = require('@json2csv/plainjs');

function getLanIp() {
  const interfaces = os.networkInterfaces();
  for (const iface of Object.values(interfaces)) {
    for (const addr of iface || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return addr.address;
      }
    }
  }
  return 'localhost';
}

function buildCheckinUrl(sessionId, subject, room, port) {
  if (process.env.REPLIT_DEV_DOMAIN) {
    return `https://${process.env.REPLIT_DEV_DOMAIN}/checkin.html?session=${sessionId}&subject=${encodeURIComponent(subject)}&room=${encodeURIComponent(room)}`;
  }
  const base = `http://${getLanIp()}:${port}`;
  return `${base}/checkin.html?session=${sessionId}&subject=${encodeURIComponent(subject)}&room=${encodeURIComponent(room)}&serverUrl=${encodeURIComponent(base)}`;
}

function createFacultyRouter({
  db,
  io,
  activeQRCodes,
  port,
  whatsappService,
  authenticateToken,
  requireFaculty,
  authorizeOwnResource,
  upload
}) {
  const router = express.Router();

  router.post('/api/faculty/upload-students', authenticateToken, requireFaculty, upload.single('excel'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Excel file is required' });

    try {
      const workbook = XLSX.readFile(req.file.path);
      const sheetName = workbook.SheetNames[0];
      const students = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);
      if (students.length === 0) {
        return res.status(400).json({ error: 'Excel file is empty' });
      }

      let processedCount = 0;
      const errors = [];

      for (let i = 0; i < students.length; i += 1) {
        const { student_id, name, email, password } = students[i];
        if (!student_id || !name || !email || !password) {
          errors.push(`Row ${i + 2}: Missing required fields`);
          continue;
        }
        try {
          const passwordHash = await bcrypt.hash(String(password), 10);
          await new Promise((resolve) => {
            db.run(
              'INSERT OR REPLACE INTO students (student_id, name, email, password_hash) VALUES (?, ?, ?, ?)',
              [student_id, name, email, passwordHash],
              (err) => {
                if (err) errors.push(`Row ${i + 2}: ${err.message}`);
                else processedCount += 1;
                resolve();
              }
            );
          });
        } catch (err) {
          errors.push(`Row ${i + 2}: ${err.message}`);
        }
      }

      return res.json({
        success: true,
        message: `Processed ${processedCount} students`,
        errors: errors.length > 0 ? errors : undefined
      });
    } catch (error) {
      return res.status(500).json({ error: `Error processing Excel file: ${error.message}` });
    } finally {
      fs.unlink(req.file.path, () => {});
    }
  });

  router.post('/api/faculty/generate-qr', authenticateToken, requireFaculty, (req, res) => {
    const { subject, room, geoRequired, location } = req.body || {};
    const facultyId = req.body?.facultyId || req.user.userId;

    if (facultyId !== req.user.userId) {
      return res.status(403).json({ error: 'Access denied: Faculty ID mismatch' });
    }
    if (!subject) {
      return res.status(400).json({ error: 'Subject is required' });
    }

    const useGeolocation = Boolean(geoRequired && location && location.latitude != null && location.longitude != null);
    if (geoRequired && (!location || location.latitude == null || location.longitude == null)) {
      return res.status(400).json({
        error: 'Latitude and longitude are required for location-based attendance sessions',
        code: 'MISSING_LOCATION_DATA'
      });
    }

    if (useGeolocation) {
      const lat = parseFloat(location.latitude);
      const lon = parseFloat(location.longitude);
      if (Number.isNaN(lat) || Number.isNaN(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return res.status(400).json({ error: 'Invalid latitude or longitude coordinates', code: 'INVALID_COORDINATES' });
      }
    }

    const sessionId = uuidv4();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const roomName = room || 'Classroom';
    const checkinUrl = buildCheckinUrl(sessionId, subject, roomName, port);
    const sessionLocation = useGeolocation
      ? {
          latitude: parseFloat(location.latitude),
          longitude: parseFloat(location.longitude),
          maxDistance: parseInt(location.maxDistance, 10) || 100
        }
      : null;

    const sessionData = {
      sessionId,
      facultyId,
      subject,
      room: roomName,
      timestamp: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
      location: sessionLocation
    };

    db.run(
      `INSERT INTO sessions (
        session_id, faculty_id, subject, room, classroom,
        qr_code_data, expires_at, latitude, longitude, radius_meters, geo_required, location_required
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        facultyId,
        subject,
        roomName,
        roomName,
        JSON.stringify(sessionData),
        expiresAt.toISOString(),
        sessionLocation ? sessionLocation.latitude : null,
        sessionLocation ? sessionLocation.longitude : null,
        sessionLocation ? sessionLocation.maxDistance : null,
        useGeolocation ? 1 : 0,
        useGeolocation ? 1 : 0
      ],
      (err) => {
        if (err) return res.status(500).json({ error: 'Failed to create session', details: err.message });

        QRCode.toDataURL(
          checkinUrl,
          { errorCorrectionLevel: 'H', margin: 2, width: 400 },
          (qrErr, qrCodeURL) => {
            if (qrErr) return res.status(500).json({ success: false, error: 'Failed to generate QR code' });

            activeQRCodes.set(sessionId, {
              facultyId,
              subject,
              room: roomName,
              expiresAt,
              qrData: sessionData,
              checkInURL: checkinUrl,
              location: sessionLocation,
              geoRequired: useGeolocation
            });

            res.json({
              success: true,
              sessionId,
              qrCode: qrCodeURL,
              expiresAt: expiresAt.toISOString(),
              subject,
              room: roomName,
              checkInURL: checkinUrl,
              geoRequired: useGeolocation,
              location: sessionLocation
            });

            io.emit('qr_generated', {
              sessionId,
              facultyId,
              subject,
              room: roomName,
              expiresAt: expiresAt.toISOString(),
              checkInURL: checkinUrl
            });

            db.all(
              'SELECT student_id FROM student_subjects WHERE subject = ? AND faculty_id = ?',
              [subject, facultyId],
              (subErr, enrolled) => {
                if (!subErr && enrolled) {
                  const notification = {
                    sessionId,
                    subject,
                    room: roomName,
                    facultyId,
                    expiresAt: expiresAt.toISOString(),
                    checkInURL: checkinUrl,
                    geoRequired: useGeolocation,
                    location: sessionLocation,
                    message: `New QR code available for ${subject}`,
                    timestamp: new Date().toISOString()
                  };
                  enrolled.forEach((student) => {
                    io.to(`student_${student.student_id}`).emit('qr_available', notification);
                  });
                }
              }
            );
          }
        );
      }
    );
  });

  router.post('/api/faculty/regenerate-qr/:sessionId', authenticateToken, requireFaculty, (req, res) => {
    const { sessionId } = req.params;
    const facultyId = req.user.userId;

    db.get('SELECT * FROM sessions WHERE session_id = ? AND faculty_id = ?', [sessionId, facultyId], (err, session) => {
      if (err) return res.status(500).json({ success: false, error: 'Database error' });
      if (!session) return res.status(404).json({ success: false, error: 'Session not found or unauthorized' });

      if (new Date() > new Date(session.expires_at)) {
        return res.status(400).json({ success: false, error: 'Cannot regenerate QR for expired session' });
      }

      const newExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
      const sessionData = session.qr_code_data ? JSON.parse(session.qr_code_data) : { sessionId, facultyId };
      sessionData.expiresAt = newExpiresAt.toISOString();

      db.run(
        'UPDATE sessions SET expires_at = ?, qr_code_data = ? WHERE session_id = ?',
        [newExpiresAt.toISOString(), JSON.stringify(sessionData), sessionId],
        (updateErr) => {
          if (updateErr) return res.status(500).json({ success: false, error: 'Failed to update session' });

          const roomName = session.room || session.classroom || 'Classroom';
          const checkinUrl = buildCheckinUrl(sessionId, session.subject, roomName, port);

          QRCode.toDataURL(checkinUrl, { errorCorrectionLevel: 'H', margin: 2, width: 400 }, (qrErr, qrCodeURL) => {
            if (qrErr) return res.status(500).json({ success: false, error: 'Failed to generate QR code' });

            const sessionLoc =
              session.latitude != null && session.longitude != null
                ? {
                    latitude: parseFloat(session.latitude),
                    longitude: parseFloat(session.longitude),
                    maxDistance: parseInt(session.radius_meters, 10) || 100
                  }
                : null;

            const existing = activeQRCodes.get(sessionId);
            if (existing) {
              existing.expiresAt = newExpiresAt;
              existing.checkInURL = checkinUrl;
              existing.qrData = sessionData;
            } else {
              activeQRCodes.set(sessionId, {
                facultyId: session.faculty_id,
                subject: session.subject,
                room: roomName,
                expiresAt: newExpiresAt,
                qrData: sessionData,
                checkInURL: checkinUrl,
                location: sessionLoc,
                geoRequired: session.geo_required === 1
              });
            }

            res.json({
              success: true,
              sessionId,
              qrCode: qrCodeURL,
              expiresAt: newExpiresAt.toISOString(),
              subject: session.subject,
              room: roomName,
              checkInURL: checkinUrl,
              geoRequired: session.geo_required === 1,
              location: sessionLoc
            });

            io.emit('qr_regenerated', {
              sessionId,
              facultyId: session.faculty_id,
              subject: session.subject,
              room: roomName,
              expiresAt: newExpiresAt.toISOString(),
              checkInURL: checkinUrl
            });
          });
        }
      );
    });
  });

  router.post('/api/faculty/end-session/:sessionId', authenticateToken, requireFaculty, (req, res) => {
    const { sessionId } = req.params;
    const facultyId = req.user.userId;

    db.get('SELECT * FROM sessions WHERE session_id = ? AND faculty_id = ?', [sessionId, facultyId], (err, session) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!session) return res.status(404).json({ error: 'Session not found or unauthorized' });
      if (session.ended_at) return res.status(400).json({ error: 'Session already ended' });

      activeQRCodes.delete(sessionId);
      db.run('UPDATE sessions SET ended_at = CURRENT_TIMESTAMP WHERE session_id = ?', [sessionId], (updateErr) => {
        if (updateErr) return res.status(500).json({ error: 'Failed to end session' });

        io.emit('session_ended', {
          sessionId,
          facultyId,
          subject: session.subject,
          room: session.room || session.classroom
        });

        setTimeout(() => whatsappService.checkAbsentStudents(sessionId), 250);
        return res.json({ success: true, message: 'Session ended successfully' });
      });
    });
  });

  router.get('/api/faculty/attendance/:sessionId', authenticateToken, requireFaculty, (req, res) => {
    const query = `
      SELECT a.student_id, s.name as student_name, a.status, a.timestamp
      FROM attendance a
      JOIN students s ON a.student_id = s.student_id
      JOIN sessions sess ON a.session_id = sess.session_id
      WHERE a.session_id = ? AND sess.faculty_id = ?
      ORDER BY a.timestamp ASC
    `;
    db.all(query, [req.params.sessionId, req.user.userId], (err, results) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      return res.json({ success: true, attendance: results || [] });
    });
  });

  router.get('/api/faculty/export-attendance/:sessionId', authenticateToken, requireFaculty, (req, res) => {
    const { sessionId } = req.params;
    db.get('SELECT faculty_id FROM sessions WHERE session_id = ?', [sessionId], (err, session) => {
      if (err) return res.status(500).json({ error: 'Database error during authorization' });
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (session.faculty_id !== req.user.userId) {
        return res.status(403).json({ error: 'Access denied: You can only export your own sessions' });
      }

      const query = `
        SELECT s.student_id as "Student ID", s.name as "Name", s.email as "Email",
               sess.subject as "Class/Subject",
               CASE WHEN a.status = 'present' THEN 'Present' WHEN a.status = 'late' THEN 'Late' ELSE 'Absent' END as "Status",
               COALESCE(datetime(a.timestamp, 'localtime'), 'Not Recorded') as "Timestamp",
               COALESCE(sess.classroom, sess.room) as "Room",
               datetime(sess.created_at, 'localtime') as "Session Date"
        FROM attendance a
        JOIN students s ON a.student_id = s.student_id
        JOIN sessions sess ON a.session_id = sess.session_id
        WHERE sess.session_id = ?
        ORDER BY a.timestamp ASC, s.name ASC
      `;

      db.all(query, [sessionId], (qErr, results) => {
        if (qErr) return res.status(500).json({ error: 'Database error during export' });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

        if (!results || results.length === 0) {
          res.setHeader('Content-Disposition', 'attachment; filename="no_data_found.csv"');
          return res.send('Student ID,Name,Email,Class/Subject,Status,Timestamp,Room,Session Date\n');
        }

        const parser = new Parser({
          fields: ['Student ID', 'Name', 'Email', 'Class/Subject', 'Status', 'Timestamp', 'Room', 'Session Date']
        });
        const csv = parser.parse(results);
        const safeSubject = results[0]['Class/Subject'].replace(/[^a-zA-Z0-9_-]/g, '_');
        res.setHeader('Content-Disposition', `attachment; filename="attendance_${safeSubject}.csv"`);
        return res.send(csv);
      });
    });
  });

  router.get('/api/faculty/export-all-attendance/:facultyId', authenticateToken, requireFaculty, authorizeOwnResource, (req, res) => {
    const query = `
      SELECT s.student_id as "Student ID", s.name as "Name", s.email as "Email",
             sess.subject as "Class/Subject",
             CASE WHEN a.status = 'present' THEN 'Present' WHEN a.status = 'late' THEN 'Late' ELSE 'Absent' END as "Status",
             COALESCE(datetime(a.timestamp, 'localtime'), 'Not Recorded') as "Timestamp",
             COALESCE(sess.classroom, sess.room) as "Room",
             datetime(sess.created_at, 'localtime') as "Session Date"
      FROM attendance a
      JOIN students s ON a.student_id = s.student_id
      JOIN sessions sess ON a.session_id = sess.session_id
      WHERE sess.faculty_id = ?
      ORDER BY sess.created_at DESC, a.timestamp ASC
    `;
    db.all(query, [req.params.facultyId], (err, results) => {
      if (err) return res.status(500).json({ error: 'Database error during export' });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      if (!results || results.length === 0) {
        res.setHeader('Content-Disposition', 'attachment; filename="no_faculty_data_found.csv"');
        return res.send('Student ID,Name,Email,Class/Subject,Status,Timestamp,Room,Session Date\n');
      }
      const parser = new Parser({
        fields: ['Student ID', 'Name', 'Email', 'Class/Subject', 'Status', 'Timestamp', 'Room', 'Session Date']
      });
      const safeId = req.params.facultyId.replace(/[^a-zA-Z0-9_-]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="all_attendance_${safeId}.csv"`);
      return res.send(parser.parse(results));
    });
  });

  router.get('/api/faculty/profile', authenticateToken, requireFaculty, (req, res) => {
    db.get('SELECT faculty_id, name, email, created_at FROM faculty WHERE faculty_id = ?', [req.user.userId], (err, faculty) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!faculty) return res.status(404).json({ error: 'Faculty not found' });
      return res.json({
        success: true,
        profile: {
          facultyId: faculty.faculty_id,
          name: faculty.name,
          email: faculty.email,
          joinedDate: faculty.created_at
        }
      });
    });
  });

  router.get('/api/students', authenticateToken, requireFaculty, (req, res) => {
    db.all('SELECT student_id, name, email, created_at FROM students ORDER BY name ASC', (err, students) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      return res.json({ success: true, students: students || [], count: students ? students.length : 0 });
    });
  });

  router.get('/api/faculty/enrolled-students', authenticateToken, requireFaculty, (req, res) => {
    const query = `
      SELECT DISTINCT s.student_id, s.name, s.email, s.phone, s.created_at, GROUP_CONCAT(ss.subject) as subjects
      FROM students s
      JOIN student_subjects ss ON s.student_id = ss.student_id
      WHERE ss.faculty_id = ?
      GROUP BY s.student_id, s.name, s.email, s.phone, s.created_at
      ORDER BY s.name ASC
    `;
    db.all(query, [req.user.userId], (err, students) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      const mapped = (students || []).map((st) => ({
        ...st,
        subjects: st.subjects ? st.subjects.split(',') : []
      }));
      return res.json({ success: true, students: mapped, count: mapped.length });
    });
  });

  router.post('/api/faculty/assign-subjects', authenticateToken, requireFaculty, (req, res) => {
    const { studentIds, subjects } = req.body || {};
    if (!Array.isArray(studentIds) || !Array.isArray(subjects) || studentIds.length === 0 || subjects.length === 0) {
      return res.status(400).json({ error: 'studentIds and subjects arrays are required' });
    }

    let processed = 0;
    const errors = [];
    const total = studentIds.length * subjects.length;

    studentIds.forEach((studentId) => {
      subjects.forEach((subject) => {
        db.run(
          'INSERT OR IGNORE INTO student_subjects (student_id, subject, faculty_id) VALUES (?, ?, ?)',
          [studentId, subject, req.user.userId],
          (err) => {
            if (err) errors.push(`Failed to assign ${subject} to ${studentId}: ${err.message}`);
            processed += 1;
            if (processed === total) {
              res.json({
                success: true,
                message: `Assigned ${subjects.length} subjects to ${studentIds.length} students`,
                errors: errors.length > 0 ? errors : undefined
              });
            }
          }
        );
      });
    });
  });

  router.get('/api/faculty/leave-requests', authenticateToken, requireFaculty, (req, res) => {
    const query = `
      SELECT lr.*, s.name as student_name, s.email as student_email
      FROM leave_requests lr
      JOIN students s ON lr.student_id = s.student_id
      WHERE lr.faculty_id = ?
      ORDER BY lr.created_at DESC
    `;
    db.all(query, [req.user.userId], (err, requests) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      return res.json({ success: true, requests: requests || [] });
    });
  });

  router.put('/api/faculty/leave-request/:id', authenticateToken, requireFaculty, (req, res) => {
    const { status, comments } = req.body || {};
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    db.run(
      'UPDATE leave_requests SET status = ?, faculty_comments = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND faculty_id = ?',
      [status, comments || '', req.params.id, req.user.userId],
      function (err) {
        if (err) return res.status(500).json({ error: 'Failed to update leave request' });
        if (this.changes === 0) return res.status(404).json({ error: 'Leave request not found' });
        return res.json({ success: true, message: `Leave request ${status} successfully` });
      }
    );
  });

  router.get('/api/faculty/attendance-data', authenticateToken, requireFaculty, (req, res) => {
    const { sessionId } = req.query;
    if (sessionId) {
      const query = `
        SELECT a.student_id, s.name, a.status, COALESCE(a.marked_at, a.timestamp) as marked_at, a.location
        FROM attendance a
        JOIN students s ON a.student_id = s.student_id
        JOIN sessions sess ON a.session_id = sess.session_id
        WHERE a.session_id = ? AND sess.faculty_id = ?
        ORDER BY COALESCE(a.marked_at, a.timestamp) DESC
      `;
      db.all(query, [sessionId, req.user.userId], (err, attendance) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        return res.json({ success: true, attendance: attendance || [] });
      });
    } else {
      const query = `
        SELECT DISTINCT s.student_id, s.name, 'absent' as status, NULL as marked_at, NULL as location
        FROM students s
        JOIN student_subjects ss ON s.student_id = ss.student_id
        WHERE ss.faculty_id = ?
        ORDER BY s.name
      `;
      db.all(query, [req.user.userId], (err, students) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        return res.json({ success: true, students: students || [] });
      });
    }
  });

  router.get('/api/faculty/analytics', authenticateToken, requireFaculty, (req, res) => {
    const facultyId = req.user.userId;
    const summaryQuery = `
      SELECT
        COUNT(CASE WHEN a.status = 'present' THEN 1 END) as total_present,
        COUNT(CASE WHEN a.status = 'late' THEN 1 END) as total_late,
        COUNT(CASE WHEN a.status = 'absent' THEN 1 END) as total_absent,
        COUNT(*) as total_records
      FROM attendance a
      JOIN sessions s ON a.session_id = s.session_id
      WHERE s.faculty_id = ? AND s.created_at >= datetime('now', '-30 days')
    `;
    const sessionsQuery = `
      SELECT
        s.session_id, s.subject, COALESCE(s.classroom, s.room) as classroom, s.created_at,
        COUNT(a.student_id) as total_students,
        COUNT(CASE WHEN a.status = 'present' THEN 1 END) as present_count,
        COUNT(CASE WHEN a.status = 'late' THEN 1 END) as late_count,
        COUNT(CASE WHEN a.status = 'absent' THEN 1 END) as absent_count
      FROM sessions s
      LEFT JOIN attendance a ON s.session_id = a.session_id
      WHERE s.faculty_id = ?
      GROUP BY s.session_id
      ORDER BY s.created_at DESC
      LIMIT 10
    `;

    db.get(summaryQuery, [facultyId], (err, summary) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      db.all(sessionsQuery, [facultyId], (err2, sessions) => {
        if (err2) return res.status(500).json({ error: 'Database error' });
        return res.json({
          success: true,
          summary: summary || { total_present: 0, total_late: 0, total_absent: 0, total_records: 0 },
          recentSessions: sessions || []
        });
      });
    });
  });

  router.get('/api/faculty/active-session', authenticateToken, requireFaculty, (req, res) => {
    db.get(
      `SELECT session_id, subject, COALESCE(classroom, room) as classroom, created_at, expires_at
       FROM sessions WHERE faculty_id = ? AND expires_at > datetime('now') AND ended_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [req.user.userId],
      (err, session) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        return res.json({ success: true, session: session || null });
      }
    );
  });

  router.get('/api/faculty/latest-session', authenticateToken, requireFaculty, (req, res) => {
    const query = `
      SELECT s.session_id, s.subject, COALESCE(s.classroom, s.room) as classroom, s.created_at, s.expires_at,
             COUNT(a.student_id) as total_students,
             COUNT(CASE WHEN a.status = 'present' THEN 1 END) as present_count,
             COUNT(CASE WHEN a.status = 'late' THEN 1 END) as late_count,
             COUNT(CASE WHEN a.status = 'absent' THEN 1 END) as absent_count
      FROM sessions s
      LEFT JOIN attendance a ON s.session_id = a.session_id
      WHERE s.faculty_id = ?
      GROUP BY s.session_id
      ORDER BY s.created_at DESC
      LIMIT 1
    `;
    db.get(query, [req.user.userId], (err, session) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      return res.json({ success: true, session: session || null });
    });
  });

  router.get('/api/faculty/activity-feed', authenticateToken, requireFaculty, (req, res) => {
    const query = `
      SELECT a.student_id, s.name as student_name, a.status,
             COALESCE(a.marked_at, a.timestamp) as marked_at, a.location,
             sess.subject, COALESCE(sess.classroom, sess.room) as classroom, sess.session_id
      FROM attendance a
      JOIN students s ON a.student_id = s.student_id
      JOIN sessions sess ON a.session_id = sess.session_id
      WHERE sess.faculty_id = ? AND COALESCE(a.marked_at, a.timestamp) >= date('now', '-7 days')
      ORDER BY COALESCE(a.marked_at, a.timestamp) DESC
      LIMIT 50
    `;
    db.all(query, [req.user.userId], (err, activities) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      return res.json({ success: true, activities: activities || [] });
    });
  });

  function clearFacultyAnalytics(facultyId, res) {
    db.run(
      'DELETE FROM attendance WHERE session_id IN (SELECT session_id FROM sessions WHERE faculty_id = ?)',
      [facultyId],
      function (err1) {
        if (err1) return res.status(500).json({ error: 'Failed to clear attendance data' });
        const attendanceDeleted = this.changes;
        db.run('DELETE FROM sessions WHERE faculty_id = ?', [facultyId], function (err2) {
          if (err2) return res.status(500).json({ error: 'Failed to clear session data' });
          return res.json({
            success: true,
            message: 'Analytics data cleared successfully',
            deleted: { attendance: attendanceDeleted, sessions: this.changes }
          });
        });
      }
    );
  }

  router.delete('/api/faculty/clear-analytics', authenticateToken, requireFaculty, (req, res) => {
    clearFacultyAnalytics(req.user.userId, res);
  });

  // Secured legacy alias used by faculty-dashboard.html
  router.delete('/api/clear-all-analytics', authenticateToken, requireFaculty, (req, res) => {
    clearFacultyAnalytics(req.user.userId, res);
  });

  router.post('/api/faculty/start-session', authenticateToken, requireFaculty, (req, res) => {
    const { subject, classroom, enableLocation } = req.body || {};
    if (!subject || !classroom) {
      return res.status(400).json({ error: 'Subject and classroom required' });
    }
    const sessionId = 'SESS-' + Date.now().toString(36).toUpperCase();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    db.run(
      'INSERT INTO sessions (session_id, faculty_id, subject, room, classroom, expires_at, geo_required, location_required) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [sessionId, req.user.userId, subject, classroom, classroom, expiresAt.toISOString(), enableLocation ? 1 : 0, enableLocation ? 1 : 0],
      (err) => {
        if (err) return res.status(500).json({ error: 'Failed to create session' });
        return res.json({ success: true, sessionId, expiresAt: expiresAt.toISOString() });
      }
    );
  });

  router.post('/api/faculty/end-session', authenticateToken, requireFaculty, (req, res) => {
    const { sessionId } = req.body || {};
    const facultyId = req.user.userId;
    if (!sessionId) return res.status(400).json({ error: 'Session ID is required' });

    const markAbsentQuery = `
      INSERT OR IGNORE INTO attendance (session_id, student_id, status, timestamp, marked_at)
      SELECT ?, ss.student_id, 'absent', datetime('now'), datetime('now')
      FROM student_subjects ss
      WHERE ss.faculty_id = ?
      AND ss.student_id NOT IN (SELECT student_id FROM attendance WHERE session_id = ?)
    `;
    db.run(markAbsentQuery, [sessionId, facultyId, sessionId], function (absentErr) {
      const absentMarked = absentErr ? 0 : this.changes;
      db.run(
        "UPDATE sessions SET expires_at = datetime('now'), ended_at = CURRENT_TIMESTAMP WHERE session_id = ? AND faculty_id = ?",
        [sessionId, facultyId],
        (err) => {
          if (err) return res.status(500).json({ error: 'Failed to end session' });
          return res.json({ success: true, message: 'Session ended', absentMarked, sessionId });
        }
      );
    });
  });

  // Secured admin/notification endpoints
  router.get('/api/manual-check-absences', authenticateToken, requireFaculty, (req, res) => {
    db.get(
      'SELECT session_id, subject FROM sessions WHERE faculty_id = ? ORDER BY created_at DESC LIMIT 1',
      [req.user.userId],
      (err, session) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        if (!session) return res.json({ success: false, message: 'No sessions found' });
        whatsappService.checkAbsentStudents(session.session_id);
        return res.json({
          success: true,
          message: 'Absence check triggered',
          sessionId: session.session_id,
          subject: session.subject
        });
      }
    );
  });

  router.post('/api/test-whatsapp', authenticateToken, requireFaculty, async (req, res) => {
    const { phone, message } = req.body || {};
    if (!phone || !message) return res.status(400).json({ error: 'Phone and message required' });
    const result = await whatsappService.sendWhatsAppNotification(phone, message);
    return res.json({ success: result.success, result });
  });

  router.get('/api/debug/database-status', authenticateToken, requireFaculty, (req, res) => {
    db.get('SELECT COUNT(*) as studentCount FROM students', [], (err, countRow) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      db.get('SELECT session_id, subject, created_at FROM sessions WHERE faculty_id = ? ORDER BY created_at DESC LIMIT 1', [req.user.userId], (err2, session) => {
        if (err2) return res.status(500).json({ error: 'Database error' });
        return res.json({
          success: true,
          studentCount: countRow?.studentCount || 0,
          latestSession: session || null,
          twilioConfigured: Boolean(process.env.TWILIO_SID && process.env.TWILIO_TOKEN)
        });
      });
    });
  });

  return router;
}

module.exports = { createFacultyRouter };
