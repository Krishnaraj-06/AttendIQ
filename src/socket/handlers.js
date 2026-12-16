const jwt = require('jsonwebtoken');

function registerSocketHandlers(io, jwtSecret) {
  io.on('connection', (socket) => {
    function joinFacultyRoom(facultyId, isAuthenticated) {
      const sanitizedId = String(facultyId).replace(/[^a-zA-Z0-9_-]/g, '');
      const roomName = `faculty_${sanitizedId}`;
      socket.join(roomName);
      socket.emit('room_joined', {
        roomName,
        facultyId: sanitizedId,
        authenticated: isAuthenticated,
        message: 'Successfully joined real-time updates'
      });
    }

    function joinStudentRoom(studentId, isAuthenticated) {
      const sanitizedId = String(studentId).replace(/[^a-zA-Z0-9_-]/g, '');
      const roomName = `student_${sanitizedId}`;
      socket.join(roomName);
      socket.emit('room_joined', {
        roomName,
        studentId: sanitizedId,
        authenticated: isAuthenticated,
        message: 'Successfully joined real-time updates'
      });
    }

    socket.on('join_faculty_dashboard', (data) => {
      const { facultyId, authToken } = data || {};
      if (!authToken) {
        if (process.env.NODE_ENV === 'production' || !facultyId || typeof facultyId !== 'string') {
          socket.emit('error', { message: 'Authentication required' });
          return;
        }
        joinFacultyRoom(facultyId, false);
        return;
      }

      jwt.verify(authToken, jwtSecret, (err, user) => {
        if (err) return socket.emit('error', { message: 'Authentication failed' });
        const effectiveId = typeof facultyId === 'string' && facultyId ? facultyId : user.userId;
        if (user.type !== 'faculty' || user.userId !== effectiveId) {
          return socket.emit('error', { message: 'Authorization failed' });
        }
        joinFacultyRoom(effectiveId, true);
      });
    });

    socket.on('join_student_dashboard', (data) => {
      const { studentId, authToken } = data || {};
      if (!authToken) {
        if (process.env.NODE_ENV === 'production' || !studentId || typeof studentId !== 'string') {
          socket.emit('error', { message: 'Authentication required' });
          return;
        }
        joinStudentRoom(studentId, false);
        return;
      }

      jwt.verify(authToken, jwtSecret, (err, user) => {
        if (err) return socket.emit('error', { message: 'Authentication failed' });
        const effectiveId = typeof studentId === 'string' && studentId ? studentId : user.userId;
        if (user.type !== 'student' || user.userId !== effectiveId) {
          return socket.emit('error', { message: 'Authorization failed' });
        }
        joinStudentRoom(effectiveId, true);
      });
    });

    socket.on('leave_faculty_dashboard', (facultyId) => {
      if (facultyId) {
        socket.leave(`faculty_${String(facultyId).replace(/[^a-zA-Z0-9_-]/g, '')}`);
      }
    });

    socket.on('leave_student_dashboard', (studentId) => {
      if (studentId) {
        socket.leave(`student_${String(studentId).replace(/[^a-zA-Z0-9_-]/g, '')}`);
      }
    });
  });
}

module.exports = { registerSocketHandlers };
