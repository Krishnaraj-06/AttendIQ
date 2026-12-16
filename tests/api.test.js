const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

async function startTestServer() {
  const instance = createApp({
    dbPath: ':memory:',
    jwtSecret: 'test-jwt-secret-for-attendiq-integration-suite'
  });
  await instance.readyPromise;
  await instance.seedDefaultUsers();

  await new Promise((resolve) => {
    instance.server.listen(0, '127.0.0.1', resolve);
  });
  const address = instance.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { instance, baseUrl };
}

test('AttendIQ API auth, QR session, geolocation attendance, and analytics flow', async () => {
  const { instance, baseUrl } = await startTestServer();

  try {
    // 1. Healthcheck
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');

    // 2. Unauthenticated requests to protected endpoints must be rejected
    const clearUnauth = await fetch(`${baseUrl}/api/clear-all-analytics`, { method: 'DELETE' });
    assert.equal(clearUnauth.status, 401);

    const debugUnauth = await fetch(`${baseUrl}/api/debug/database-status`);
    assert.equal(debugUnauth.status, 401);

    const attUnauth = await fetch(`${baseUrl}/api/faculty/attendance/fake-session`);
    assert.equal(attUnauth.status, 401);

    // 3. Path traversal / sensitive file rejection
    const blockedPkg = await fetch(`${baseUrl}/js/weights/..%2F..%2Fpackage.json`);
    assert.equal(blockedPkg.status, 403);

    const badWeight = await fetch(`${baseUrl}/js/weights/bad%24name.bin`);
    assert.equal(badWeight.status, 400);

    // 4. Faculty login (valid & invalid)
    const badLogin = await fetch(`${baseUrl}/api/faculty/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'faculty@test.com', password: 'wrong' })
    });
    assert.equal(badLogin.status, 401);

    const facultyLogin = await fetch(`${baseUrl}/api/faculty/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'faculty@test.com', password: 'password123' })
    });
    assert.equal(facultyLogin.status, 200);
    const { token: facultyToken } = await facultyLogin.json();
    assert.ok(facultyToken);

    // 5. Generate QR session with geolocation boundary
    const qrRes = await fetch(`${baseUrl}/api/faculty/generate-qr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${facultyToken}`
      },
      body: JSON.stringify({
        facultyId: 'faculty001',
        subject: 'Computer Science 101',
        room: 'Lab 204',
        geoRequired: true,
        location: { latitude: 18.5204, longitude: 73.8567, maxDistance: 100 }
      })
    });
    assert.equal(qrRes.status, 200);
    const qrBody = await qrRes.json();
    assert.equal(qrBody.success, true);
    assert.ok(qrBody.sessionId);

    // 6. Student login
    const stuLogin = await fetch(`${baseUrl}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@test.com', password: 'student123' })
    });
    assert.equal(stuLogin.status, 200);
    const { token: studentToken } = await stuLogin.json();

    // 7. Student outside classroom radius must be rejected (403)
    const farMark = await fetch(`${baseUrl}/api/student/mark-attendance`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({
        sessionId: qrBody.sessionId,
        faceVerified: true,
        faceDistance: 0.25,
        location: { latitude: 18.5304, longitude: 73.8567 }
      })
    });
    assert.equal(farMark.status, 403);
    const farBody = await farMark.json();
    assert.equal(farBody.code, 'OUTSIDE_CLASSROOM_RADIUS');

    // 8. Student inside classroom radius succeeds (200)
    const okMark = await fetch(`${baseUrl}/api/student/mark-attendance`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({
        sessionId: qrBody.sessionId,
        faceVerified: true,
        faceDistance: 0.25,
        location: { latitude: 18.5205, longitude: 73.8568 }
      })
    });
    assert.equal(okMark.status, 200);
    const okBody = await okMark.json();
    assert.equal(okBody.success, true);

    // 9. Idempotent double-scan returns alreadyMarked=true
    const dupMark = await fetch(`${baseUrl}/api/student/mark-attendance`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({
        sessionId: qrBody.sessionId,
        faceVerified: true,
        faceDistance: 0.25,
        location: { latitude: 18.5205, longitude: 73.8568 }
      })
    });
    assert.equal(dupMark.status, 200);
    const dupBody = await dupMark.json();
    assert.equal(dupBody.alreadyMarked, true);

    // 10. Faculty analytics & attendance endpoints work without SQL schema errors
    const analyticsRes = await fetch(`${baseUrl}/api/faculty/analytics`, {
      headers: { Authorization: `Bearer ${facultyToken}` }
    });
    assert.equal(analyticsRes.status, 200);
    const analytics = await analyticsRes.json();
    assert.equal(analytics.summary.total_records, 1);

    // 11. Leave request create + faculty approval
    const leaveCreate = await fetch(`${baseUrl}/api/student/leave-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({
        facultyId: 'faculty001',
        subject: 'Computer Science 101',
        leaveDate: '2026-12-20',
        reasonCategory: 'Medical',
        reasonText: 'Doctor appointment'
      })
    });
    assert.equal(leaveCreate.status, 200);
    const { requestId } = await leaveCreate.json();

    const leaveApprove = await fetch(`${baseUrl}/api/faculty/leave-request/${requestId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${facultyToken}`
      },
      body: JSON.stringify({ status: 'approved', comments: 'Approved' })
    });
    assert.equal(leaveApprove.status, 200);
  } finally {
    await instance.close();
  }
});
