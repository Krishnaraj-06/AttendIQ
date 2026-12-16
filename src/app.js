const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const socketIo = require('socket.io');
const cors = require('cors');
const multer = require('multer');

const { resolveJwtSecret, createCorsOptions } = require('./config/env');
const { initDatabase } = require('./db/database');
const { createAuthMiddleware } = require('./middleware/auth');
const { createRateLimiter } = require('./utils/rateLimiter');
const { escapeHtml } = require('./utils/html');
const { createWhatsAppService } = require('./services/whatsapp');
const { registerSocketHandlers } = require('./socket/handlers');
const { createAuthRouter } = require('./routes/auth');
const { createStudentRouter } = require('./routes/student');
const { createFacultyRouter } = require('./routes/faculty');

const ROOT_DIR = path.resolve(__dirname, '..');

function createUploadMiddleware() {
  const uploadDir = path.join(ROOT_DIR, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const storage = multer.diskStorage({
    destination(req, file, cb) {
      cb(null, uploadDir);
    },
    filename(req, file, cb) {
      cb(null, `${Date.now()}-${path.basename(file.originalname)}`);
    }
  });

  const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter(req, file, cb) {
      const allowed = [
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-excel'
      ];
      cb(allowed.includes(file.mimetype) ? null : new Error('Only Excel files are allowed'), allowed.includes(file.mimetype));
    }
  });

  const imageUpload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter(req, file, cb) {
      const ok = file.mimetype && file.mimetype.startsWith('image/');
      cb(ok ? null : new Error('Only image files are allowed'), Boolean(ok));
    }
  });

  return { upload, imageUpload };
}

function createApp(options = {}) {
  const port = options.port || process.env.PORT || 5000;
  const jwtSecret = resolveJwtSecret(options.jwtSecret);
  const corsOptions = createCorsOptions();

  const app = express();
  const server = http.createServer(app);
  const io = socketIo(server, {
    cors: corsOptions,
    transports: ['websocket', 'polling']
  });

  app.use(cors(corsOptions));
  app.options('*', cors(corsOptions));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // Prevent direct static exposure of databases, secrets, or manifests
  app.use((req, res, next) => {
    const blocked = ['.db', '.sqlite', '.sqlite3', 'package.json', 'package-lock.json', '.env', '.key', '.cert'];
    if (blocked.some((ext) => req.path.toLowerCase().endsWith(ext))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    return next();
  });

  app.use('/css', express.static(path.join(ROOT_DIR, 'css')));
  app.use('/js', express.static(path.join(ROOT_DIR, 'js')));
  app.use('/uploads', express.static(path.join(ROOT_DIR, 'uploads')));

  // Safe weights proxy/cache (prevents path traversal)
  app.get('/js/weights/:fileName', async (req, res) => {
    try {
      const safeName = path.basename(req.params.fileName || '');
      if (!safeName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) {
        return res.status(400).json({ error: 'Invalid model filename' });
      }
      const localDir = path.join(ROOT_DIR, 'js', 'weights');
      const localPath = path.join(localDir, safeName);
      if (fs.existsSync(localPath)) {
        return res.sendFile(localPath);
      }

      const cdnBase = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/model/';
      const response = await fetch(cdnBase + encodeURIComponent(safeName));
      if (!response.ok) {
        return res.status(response.status).json({ error: `Failed to fetch model: ${safeName}` });
      }
      const buf = Buffer.from(await response.arrayBuffer());
      await fs.promises.mkdir(localDir, { recursive: true });
      await fs.promises.writeFile(localPath, buf);
      if (safeName.endsWith('.json')) res.type('application/json');
      return res.send(buf);
    } catch {
      return res.status(500).json({ error: 'Weights proxy error' });
    }
  });

  // HTML page routes
  const htmlPages = [
    ['/', 'index.html'],
    ['/login.html', 'login.html'],
    ['/faculty-dashboard.html', 'faculty-dashboard.html'],
    ['/student-dashboard.html', 'student-dashboard.html'],
    ['/student-checkin.html', 'student-checkin.html'],
    ['/checkin.html', 'checkin.html'],
    ['/face-registration.html', 'face-registration.html'],
    ['/face-verification.html', 'face-verification.html'],
    ['/student-leave-request.html', 'student-leave-request.html']
  ];
  for (const [route, file] of htmlPages) {
    app.get(route, (req, res) => res.sendFile(path.join(ROOT_DIR, file)));
  }

  const { db, readyPromise, seedDefaultUsers, closeDb } = initDatabase(options.dbPath);
  const activeQRCodes = new Map();
  const qrCleanupTimer = setInterval(() => {
    const now = new Date();
    for (const [sessionId, sessionData] of activeQRCodes.entries()) {
      if (now > sessionData.expiresAt) {
        activeQRCodes.delete(sessionId);
      }
    }
  }, 60000);
  if (typeof qrCleanupTimer.unref === 'function') qrCleanupTimer.unref();

  const { authenticateToken, requireFaculty, authorizeOwnResource } = createAuthMiddleware(jwtSecret);
  const { checkRateLimit, stopCleanup } = createRateLimiter();
  const whatsappService = createWhatsAppService(db);
  const { upload, imageUpload } = createUploadMiddleware();

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', service: 'attendiq' });
  });

  app.get('/api/session/:sessionId', (req, res) => {
    const session = activeQRCodes.get(req.params.sessionId);
    if (!session) {
      return res.status(404).json({ error: 'Session not found or expired' });
    }
    return res.json({
      success: true,
      sessionId: req.params.sessionId,
      subject: session.subject,
      room: session.room,
      expiresAt: session.expiresAt instanceof Date ? session.expiresAt.toISOString() : session.expiresAt,
      geoRequired: Boolean(session.geoRequired),
      location: session.location || null
    });
  });

  app.use(createAuthRouter({ db, jwtSecret }));
  app.use(
    createStudentRouter({
      db,
      io,
      activeQRCodes,
      checkRateLimit,
      authenticateToken,
      imageUpload
    })
  );
  app.use(
    createFacultyRouter({
      db,
      io,
      activeQRCodes,
      port,
      whatsappService,
      authenticateToken,
      requireFaculty,
      authorizeOwnResource,
      upload
    })
  );

  app.get('/checkin-success/:sessionId/:studentId', (req, res) => {
    const { sessionId, studentId } = req.params;
    const query = `
      SELECT a.status, a.timestamp, s.subject, st.name as student_name
      FROM attendance a
      JOIN sessions s ON a.session_id = s.session_id
      JOIN students st ON a.student_id = st.student_id
      WHERE a.session_id = ? AND a.student_id = ?
    `;
    db.get(query, [sessionId, studentId], (err, record) => {
      if (err) return res.status(500).send('Database error');
      if (!record) return res.status(404).send('Attendance record not found');

      const safeName = escapeHtml(record.student_name);
      const safeSubject = escapeHtml(record.subject);
      const safeStatus = escapeHtml(record.status);
      const safeSession = escapeHtml(sessionId.slice(0, 8));

      return res.send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Check-in Successful - AttendIQ</title></head>
<body>
  <h1>Check-in Successful</h1>
  <p>Student: ${safeName}</p>
  <p>Subject: ${safeSubject}</p>
  <p>Status: ${safeStatus}</p>
  <p>Session: ${safeSession}...</p>
  <a href="/student-dashboard.html">Back to Dashboard</a>
</body>
</html>`);
    });
  });

  app.use((err, req, res, next) => {
    if (err.message === 'Not allowed by CORS') {
      return res.status(403).json({ error: 'Not allowed by CORS' });
    }
    if (err instanceof multer.MulterError || err.message?.includes('Only ')) {
      return res.status(400).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error' });
  });

  registerSocketHandlers(io, jwtSecret);

  async function close() {
    clearInterval(qrCleanupTimer);
    stopCleanup();
    await new Promise((resolve) => io.close(resolve));
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeDb();
  }

  return { app, server, io, db, activeQRCodes, readyPromise, seedDefaultUsers, close };
}

module.exports = { createApp };
