# AttendIQ

**Smart QR, Geolocation, and Face-Verified Attendance Management System**

AttendIQ is a full-stack attendance platform built with Node.js, Express, Socket.IO, SQLite, and client-side `face-api.js` verification. It prevents proxy attendance by combining expiring QR sessions, Haversine classroom geofencing, facial descriptor verification, per-student rate limiting, and real-time faculty/student WebSocket updates.

---

## 1. Problem Statement & Overview

Traditional classroom attendance workflows suffer from manual roll-call overhead and proxy attendance when students share static QR codes or links remotely. AttendIQ solves this by requiring three concurrent verification signals at check-in: an active server-tracked QR session, Haversine GPS proximity inside the classroom geofence, and client-side facial descriptor matching—paired with real-time Socket.IO updates for faculty.

---

## 2. Key Features

- **Role-Based JWT Authentication**: Separate faculty and student login flows backed by `bcrypt` password hashing and 30-day JWT tokens with refresh support.
- **Dynamic QR Session Management**: Faculty generate expiring (10-minute) QR codes with optional GPS coordinates and configurable geofence radius (default 100 m).
- **Proxy-Prevention Check-In Pipeline**:
  - Haversine distance validation against classroom coordinates (`OUTSIDE_CLASSROOM_RADIUS` rejection).
  - Client-side face descriptor verification (`face-api.js`) with threshold gating (`<= 0.45`).
  - Per-student, per-session rate limiting (5 attempts/minute) and server-side idempotency checks.
- **Real-Time Socket.IO Sync**: Live attendance stream to faculty rooms (`faculty_<id>`) and student rooms (`student_<id>`).
- **Analytics, Leave Management & Exports**: 30-day attendance summaries, activity feed, student leave request workflows, Excel roster import (`xlsx`), CSV attendance exports (`@json2csv/plainjs`), and optional Twilio WhatsApp absence notifications.

---

## 2. Architecture

### System Architecture

```mermaid
flowchart LR
    Client["Browser Clients<br/>(Faculty & Student Dashboards)"] -->|HTTPS / REST + JWT| Express["Express API Server<br/>(src/app.js)"]
    Client <-->|WebSockets| SocketIO["Socket.IO Rooms<br/>(faculty_id / student_id)"]
    Client -->|Face Embeddings| FaceAPI["face-api.js Models<br/>(/js/weights/*)"]

    Express --> Auth["JWT & RBAC Middleware<br/>(src/middleware/auth.js)"]
    Express --> Geo["Haversine & Rate Limiter<br/>(src/utils/geo.js, rateLimiter.js)"]
    Express --> DB[("SQLite Database<br/>(src/db/database.js)")]
    Express --> Twilio["WhatsApp Alerts<br/>(src/services/whatsapp.js)"]
```

### Attendance Check-In Verification Flow

```mermaid
sequenceDiagram
    participant Fac as Faculty Dashboard
    participant API as Express + Socket.IO
    participant Stu as Student Check-In
    participant DB as SQLite

    Fac->>API: POST /api/faculty/generate-qr (JWT, subject, room, GPS)
    API->>DB: INSERT INTO sessions
    API-->>Fac: QR Data URL + sessionId
    API-->>Stu: Socket event qr_available (enrolled room)

    Stu->>API: POST /api/student/mark-attendance (JWT, sessionId, GPS, faceVerified)
    API->>API: Check rate limit (<= 5/min) & session expiry
    API->>API: Verify faceVerified & Haversine distance <= maxDistance
    API->>DB: Check idempotency & INSERT INTO attendance
    API-->>Stu: 200 OK (present / late / alreadyMarked)
    API-->>Fac: Emit attendance_update to faculty room
```

### Database Schema (ER Diagram)

```mermaid
erDiagram
    STUDENTS ||--o{ STUDENT_SUBJECTS : enrolls
    FACULTY ||--o{ STUDENT_SUBJECTS : teaches
    FACULTY ||--o{ SESSIONS : creates
    SESSIONS ||--o{ ATTENDANCE : records
    STUDENTS ||--o{ ATTENDANCE : marks
    STUDENTS ||--o| PROFILE_PHOTOS : has
    STUDENTS ||--o{ LEAVE_REQUESTS : submits
    FACULTY ||--o{ LEAVE_REQUESTS : reviews

    STUDENTS {
        string student_id PK
        string name
        string email UK
        string password_hash
        string phone
    }
    FACULTY {
        string faculty_id PK
        string name
        string email UK
        string password_hash
    }
    SESSIONS {
        string session_id PK
        string faculty_id FK
        string subject
        string classroom
        datetime expires_at
        float latitude
        float longitude
        int radius_meters
        bool geo_required
    }
    ATTENDANCE {
        int id PK
        string session_id FK
        string student_id FK
        string status
        datetime marked_at
        string location
    }
    LEAVE_REQUESTS {
        int id PK
        string student_id FK
        string faculty_id FK
        string subject
        date leave_date
        string status
    }
```

---

## 3. Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Runtime & API** | Node.js (>= 18), Express 4, Socket.IO 4 |
| **Database** | SQLite (`sqlite3`) with idempotent schema migrations |
| **Security** | `jsonwebtoken` (JWT), `bcryptjs`, `cors`, path-safe static weights proxy |
| **Data & Exports** | `multer` (file uploads), `xlsx` (Excel roster import), `@json2csv/plainjs` (CSV export), `qrcode` |
| **Frontend** | HTML5, CSS3, Vanilla JS, `face-api.js` (client-side descriptors) |
| **Notifications** | Twilio WhatsApp API (optional) |
| **Testing & CI** | Node built-in `node --test` integration suite + GitHub Actions |

---

## 4. Repository Structure

```text
AttendIQ/
├── .github/workflows/ci.yml    # Automated CI running node --test
├── src/
│   ├── config/env.js           # CORS, ALLOWED_ORIGINS, JWT_SECRET validation
│   ├── db/database.js          # SQLite setup, 7-table schema, idempotent migrations
│   ├── middleware/auth.js      # JWT verification & faculty RBAC guards
│   ├── routes/
│   │   ├── auth.js             # Student/faculty login & token refresh
│   │   ├── student.js          # Attendance marking, face registration, leave requests
│   │   └── faculty.js          # QR generation, analytics, CSV export, student import
│   ├── services/whatsapp.js    # Lazy Twilio WhatsApp absence notifications
│   ├── socket/handlers.js      # Authenticated Socket.IO room management
│   ├── utils/
│   │   ├── geo.js              # Haversine distance calculation
│   │   ├── html.js             # HTML escaping helper
│   │   └── rateLimiter.js      # Per-student/session sliding window rate limiter
│   └── app.js                  # Express + Socket.IO app factory (testable)
├── tests/
│   ├── api.test.js             # End-to-end API & SQLite integration tests
│   └── geo_ratelimit.test.js   # Unit tests for Haversine, rate limiter, XSS escaping
├── server.js                   # Server entrypoint
├── *.html, css/, js/           # Dashboards, QR check-in UI, face-api assets
├── .env.example                # Environment template
├── package.json
└── railway.json                # Deployment configuration
```

---

## 5. Installation & Configuration

```bash
git clone https://github.com/Krishnaraj-06/AttendIQ.git
cd AttendIQ
npm install
cp .env.example .env
```

### Environment Variables

| Variable | Required | Description |
| :--- | :--- | :--- |
| `PORT` | No | Server port (default `5000`) |
| `NODE_ENV` | No | `development` or `production` |
| `JWT_SECRET` | Yes in prod | Strong 64-byte hex secret (`node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`) |
| `DB_PATH` | No | SQLite file path (default `attendiq.db`) |
| `ALLOWED_ORIGINS` | Prod | Comma-separated origins for strict production CORS |
| `SEED_DEMO_USERS` | No | Set `true` in dev to seed sample faculty/student accounts |
| `TWILIO_SID`, `TWILIO_TOKEN` | No | Optional Twilio credentials for WhatsApp absence alerts |

---

## 6. Execution & Testing

### Start Server

```bash
npm start        # Production / standard start
npm run dev      # Development with nodemon
```

### Run Test Suite

```bash
npm test
```

Runs `tests/geo_ratelimit.test.js` and `tests/api.test.js` against an isolated in-memory SQLite database (`:memory:`).

---

## 7. API Overview

| Method | Endpoint | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Health check |
| `POST` | `/api/student/login`, `/api/faculty/login` | Public | Issue JWT |
| `GET` | `/api/session/:sessionId` | Public | Fetch active QR session metadata |
| `POST` | `/api/faculty/generate-qr` | Faculty JWT | Create QR session + geofence |
| `POST` | `/api/student/mark-attendance` | Student JWT | Verify face + GPS + mark attendance |
| `GET` | `/api/faculty/analytics` | Faculty JWT | 30-day summary & recent sessions |
| `GET` | `/api/faculty/export-attendance/:sessionId` | Faculty JWT | Export session attendance as CSV |
| `POST` | `/api/student/leave-request` | Student JWT | Submit leave request |
| `PUT` | `/api/faculty/leave-request/:id` | Faculty JWT | Approve or reject leave request |

---

## 8. Engineering Decisions

- **App Factory Pattern (`src/app.js`)**: Decoupled Express/Socket.IO creation from `server.listen()` and injected SQLite `dbPath` so `node --test` integration tests run against an isolated `:memory:` database without port collisions.
- **Multi-Layer Proxy Prevention**: Server-side timestamp classification (`present` vs `late`), idempotent `(session_id, student_id)` uniqueness, Haversine geofence check (`src/utils/geo.js`), and per-student/session sliding-window rate limiting (`src/utils/rateLimiter.js`).
- **Path-Safe Model Weights Proxy**: `/js/weights/:fileName` sanitizes paths via `path.basename` + regex validation before caching `face-api.js` weights locally.

---

## 9. Deployment Readiness & Demo Views

- **UI Entrypoints**: `/login.html`, `/faculty-dashboard.html`, `/student-dashboard.html`, `/checkin.html`, `/face-registration.html`, `/student-leave-request.html`.
- **Recommended Hosting**: Render (Node Web Service) or Railway (configured via `railway.json`).
- **Database Persistence**: SQLite writes to `DB_PATH` on local disk; attach a persistent volume (e.g., `/data/attendiq.db`) on Render/Railway, or migrate `src/db/database.js` to PostgreSQL for multi-instance scaling.
- **Required Production Env**: `NODE_ENV=production`, `JWT_SECRET`, `ALLOWED_ORIGINS`, `SEED_DEMO_USERS=false`.

---

## 10. Limitations & Future Improvements

- `POST /api/student/compare-faces` currently acts as a server stub while actual descriptor distance verification runs client-side in `face-api.js`; moving descriptor matching server-side is a straightforward next step.
- Active QR sessions are cached in an in-memory `Map`; moving active session lookup exclusively to SQLite or Redis will support horizontal scaling.
- `multer` is currently on `1.4.5-lts.2` for Express 4 compatibility; upgrading to `multer@2.x` is recommended for future maintenance.
