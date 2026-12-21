
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { z } = require("zod");
require("dotenv").config();

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

const PORT = process.env.PORT || 3005;

// Verify patient login token
function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({
      message: "Authentication token required",
    });
  }

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET, {
      issuer: "healthcare-360-auth",
    });

    next();
  } catch (error) {
    return res.status(403).json({
      message: "Invalid or expired token",
    });
  }
}

// Validate appointment ID
const appointmentSchema = z.object({
  appointmentId: z.number().int().positive(),
});

// Health check
app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      service: "notification-service",
      status: "healthy",
      database: "connected",
      emailMode: "MOCK",
    });
  } catch (error) {
    res.status(503).json({
      service: "notification-service",
      status: "unhealthy",
      message: "Database connection failed",
    });
  }
});

// Create mock appointment confirmation email
app.post(
  "/notifications/appointments/confirmation",
  authenticateToken,
  async (req, res) => {
    const validation = appointmentSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        message: "Invalid appointment ID",
      });
    }

    const { appointmentId } = validation.data;

    try {
      const result = await pool.query(
        `SELECT
           a.id AS appointment_id,
           a.appointment_date,
           a.status,
           u.name AS patient_name,
           u.email AS patient_email,
           d.name AS doctor_name,
           d.specialty
         FROM appointments a
         JOIN users u ON u.id = a.patient_id
         JOIN doctors d ON d.id = a.doctor_id
         WHERE a.id = $1 AND a.patient_id = $2`,
        [appointmentId, req.user.sub]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Appointment not found",
        });
      }

      const appointment = result.rows[0];

      if (appointment.status !== "CONFIRMED") {
        return res.status(409).json({
          message: "Appointment is not confirmed yet",
        });
      }

      const subject =
        "Healthcare 360 - Appointment Confirmation";

      const emailMessage = `Hello ${appointment.patient_name},

Your appointment has been confirmed.

Doctor: ${appointment.doctor_name}
Specialty: ${appointment.specialty}
Date: ${appointment.appointment_date}

Thank you for choosing Healthcare 360.`;

      const mockMessageId = `MOCK-${Date.now()}`;

      await pool.query(
        `INSERT INTO notifications
         (user_id, appointment_id, channel, status,
          provider_message_id, recipient_email, subject, message)
         VALUES ($1, $2, 'EMAIL', 'MOCK_SENT', $3, $4, $5, $6)`,
        [
          req.user.sub,
          appointmentId,
          mockMessageId,
          appointment.patient_email,
          subject,
          emailMessage
        ]
      );

      return res.json({
        message: "Mock email created successfully",
        emailMode: "MOCK",
        email: {
          to: appointment.patient_email,
          subject: subject,
          message: emailMessage,
          status: "MOCK_SENT",
        },
        appointmentId,
      });

    } catch (error) {
      console.error("Notification error:", error);

      return res.status(500).json({
        message: "Unable to create mock email",
      });
    }
  }
);

// Get logged-in patient's notification history
app.get("/notifications", authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         id,
         appointment_id,
         channel,
         status,
         recipient_email,
         subject,
         message,
         created_at
       FROM notifications
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [req.user.sub]
    );

    res.json({
      notifications: result.rows
    });

  } catch (error) {
    console.error("Notification history error:", error);

    res.status(500).json({
      message: "Unable to load notifications"
    });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`Notification service running on port ${PORT}`);
});

// Graceful shutdown
process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});
  1 