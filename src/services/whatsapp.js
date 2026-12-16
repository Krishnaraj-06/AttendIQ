const twilio = require('twilio');

function createWhatsAppService(db) {
  function getClient() {
    const sid = process.env.TWILIO_SID;
    const token = process.env.TWILIO_TOKEN;
    if (!sid || !token) {
      return null;
    }
    return twilio(sid, token);
  }

  async function sendWhatsAppNotification(phoneNumber, message) {
    const client = getClient();
    const encodedMessage = encodeURIComponent(message);
    const whatsappUrl = `https://wa.me/91${phoneNumber}?text=${encodedMessage}`;

    if (!client) {
      return {
        success: false,
        error: 'Twilio credentials not configured',
        fallbackUrl: whatsappUrl
      };
    }

    try {
      const from = process.env.TWILIO_WHATSAPP_FROM || 'whatsapp:+14155238886';
      const result = await client.messages.create({
        body: message,
        from,
        to: `whatsapp:+91${phoneNumber}`
      });
      return { success: true, sid: result.sid };
    } catch (error) {
      let errorReason = error.message || 'Unknown error';
      if (error.code === 63038) {
        errorReason = 'Daily message limit exceeded';
      } else if (error.code === 63016) {
        errorReason = 'WhatsApp sandbox not configured for recipient';
      } else if (error.code === 21211) {
        errorReason = 'Invalid phone number format';
      } else if (error.code === 20003) {
        errorReason = 'Twilio authentication failed';
      }

      return {
        success: false,
        error: errorReason,
        code: error.code,
        fallbackUrl: whatsappUrl
      };
    }
  }

  function checkAbsentStudents(sessionId) {
    db.get('SELECT * FROM sessions WHERE session_id = ?', [sessionId], (err, session) => {
      if (err || !session) return;

      const absentQuery = `
        SELECT s.name, s.phone, s.student_id, s.email
        FROM students s
        JOIN student_subjects ss ON s.student_id = ss.student_id
        LEFT JOIN attendance a ON s.student_id = a.student_id AND a.session_id = ?
        WHERE ss.subject = ? AND ss.faculty_id = ?
        AND a.student_id IS NULL
      `;

      db.all(absentQuery, [sessionId, session.subject, session.faculty_id], async (qErr, absentStudents) => {
        if (qErr || !absentStudents || absentStudents.length === 0) return;

        for (const student of absentStudents) {
          if (!student.phone) continue;
          const message = `Hi ${student.name}, you missed the ${session.subject} session today. Please attend the next class. - AttendIQ`;
          const result = await sendWhatsAppNotification(student.phone, message);
          if (!result.success && result.code === 63038) {
            break;
          }
        }
      });
    });
  }

  return { getClient, sendWhatsAppNotification, checkAbsentStudents };
}

module.exports = { createWhatsAppService };
