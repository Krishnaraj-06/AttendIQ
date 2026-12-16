const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');

function runAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function allAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

function initDatabase(dbPath = process.env.DB_PATH || 'attendiq.db') {
  const db = new sqlite3.Database(dbPath);

  async function migrate() {
    await runAsync(
      db,
      `CREATE TABLE IF NOT EXISTS students (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        phone TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    );

    await runAsync(
      db,
      `CREATE TABLE IF NOT EXISTS faculty (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        faculty_id TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    );

    await runAsync(
      db,
      `CREATE TABLE IF NOT EXISTS student_subjects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        faculty_id TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (student_id) REFERENCES students (student_id),
        FOREIGN KEY (faculty_id) REFERENCES faculty (faculty_id),
        UNIQUE(student_id, subject)
      )`
    );

    await runAsync(
      db,
      `CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT UNIQUE NOT NULL,
        faculty_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        room TEXT DEFAULT 'Classroom',
        classroom TEXT DEFAULT 'Classroom',
        qr_code_data TEXT,
        expires_at DATETIME NOT NULL,
        latitude REAL,
        longitude REAL,
        radius_meters INTEGER DEFAULT 100,
        geo_required BOOLEAN DEFAULT 1,
        location_required BOOLEAN DEFAULT 1,
        ended_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    );

    await runAsync(
      db,
      `CREATE TABLE IF NOT EXISTS attendance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        student_id TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        marked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        location TEXT,
        status TEXT CHECK(status IN ('present', 'late', 'absent')) DEFAULT 'present'
      )`
    );

    await runAsync(
      db,
      `CREATE TABLE IF NOT EXISTS profile_photos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id TEXT UNIQUE NOT NULL,
        photo_path TEXT NOT NULL,
        face_descriptor TEXT,
        uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (student_id) REFERENCES students (student_id) ON DELETE CASCADE
      )`
    );

    await runAsync(
      db,
      `CREATE TABLE IF NOT EXISTS leave_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id TEXT NOT NULL,
        faculty_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        leave_date DATE NOT NULL,
        reason_category TEXT NOT NULL,
        reason_text TEXT NOT NULL,
        status TEXT CHECK(status IN ('pending', 'approved', 'rejected')) DEFAULT 'pending',
        faculty_comments TEXT DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (student_id) REFERENCES students (student_id),
        FOREIGN KEY (faculty_id) REFERENCES faculty (faculty_id)
      )`
    );

    await runAsync(
      db,
      `CREATE UNIQUE INDEX IF NOT EXISTS unique_attendance ON attendance(session_id, student_id)`
    );

    // Ensure idempotent migration for pre-existing attendiq.db deployments
    const sessionCols = (await allAsync(db, 'PRAGMA table_info(sessions)')).map((c) => c.name);
    const sessionMigrations = [
      ['latitude', 'ALTER TABLE sessions ADD COLUMN latitude REAL'],
      ['longitude', 'ALTER TABLE sessions ADD COLUMN longitude REAL'],
      ['radius_meters', 'ALTER TABLE sessions ADD COLUMN radius_meters INTEGER DEFAULT 100'],
      ['geo_required', 'ALTER TABLE sessions ADD COLUMN geo_required BOOLEAN DEFAULT 1'],
      ['location_required', 'ALTER TABLE sessions ADD COLUMN location_required BOOLEAN DEFAULT 1'],
      ['classroom', "ALTER TABLE sessions ADD COLUMN classroom TEXT DEFAULT 'Classroom'"],
      ['ended_at', 'ALTER TABLE sessions ADD COLUMN ended_at DATETIME']
    ];
    for (const [col, stmt] of sessionMigrations) {
      if (!sessionCols.includes(col)) {
        await runAsync(db, stmt);
      }
    }

    const attendanceCols = (await allAsync(db, 'PRAGMA table_info(attendance)')).map((c) => c.name);
    const attendanceMigrations = [
      ['marked_at', 'ALTER TABLE attendance ADD COLUMN marked_at DATETIME DEFAULT CURRENT_TIMESTAMP'],
      ['location', 'ALTER TABLE attendance ADD COLUMN location TEXT']
    ];
    for (const [col, stmt] of attendanceMigrations) {
      if (!attendanceCols.includes(col)) {
        await runAsync(db, stmt);
      }
    }
  }

  async function seedDefaultUsers() {
    const facultyPassword = await bcrypt.hash(process.env.DEMO_FACULTY_PASSWORD || 'password123', 10);
    await runAsync(
      db,
      'INSERT OR IGNORE INTO faculty (faculty_id, name, email, password_hash) VALUES (?, ?, ?, ?)',
      ['faculty001', 'Dr. John Smith', 'faculty@test.com', facultyPassword]
    );

    const studentPassword = await bcrypt.hash(process.env.DEMO_STUDENT_PASSWORD || 'student123', 10);
    const demoStudents = [
      ['STU001', 'Alice Johnson', 'alice@test.com'],
      ['STU002', 'Smith Kumar', 'smith@test.com'],
      ['STU003', 'Krishnaraj Singh', 'krishnaraj@test.com'],
      ['STU004', 'Pratik Sharma', 'pratik@test.com'],
      ['STU005', 'Bob Wilson', 'bob@test.com'],
      ['STU006', 'Carol Davis', 'carol@test.com'],
      ['STU007', 'David Brown', 'david@test.com'],
      ['STU008', 'Eva Singh', 'eva@test.com']
    ];

    for (const [studentId, name, email] of demoStudents) {
      await runAsync(
        db,
        'INSERT OR IGNORE INTO students (student_id, name, email, password_hash) VALUES (?, ?, ?, ?)',
        [studentId, name, email, studentPassword]
      );
    }

    const defaultSubjects = ['Computer Science 101', 'Mathematics 201', 'Physics 301'];
    for (const [studentId] of demoStudents) {
      for (const subject of defaultSubjects) {
        await runAsync(
          db,
          'INSERT OR IGNORE INTO student_subjects (student_id, subject, faculty_id) VALUES (?, ?, ?)',
          [studentId, subject, 'faculty001']
        );
      }
    }
  }

  function closeDb() {
    return new Promise((resolve, reject) => {
      db.close((err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  const readyPromise = migrate();

  return { db, readyPromise, seedDefaultUsers, closeDb };
}

module.exports = { initDatabase };
