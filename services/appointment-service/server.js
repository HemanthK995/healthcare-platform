
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { z } = require("zod");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3003;

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "10kb" }));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

// Validate JWT
function authenticateToken(req, res, next) {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(" ")[1];

    if (!token) {
        return res.status(401).json({
            error: "Authentication token required."
        });
    }

    try {
        req.user = jwt.verify(token, process.env.JWT_SECRET, {
            issuer: "healthcare-360-auth"
        });
        next();
    } catch (error) {
        return res.status(401).json({
            error: "Invalid or expired token."
        });
    }
}

const appointmentSchema = z.object({
    doctorId: z.number().int().positive(),
    appointmentDate: z.string().date(),
    reason: z.string().trim().min(3).max(500)
});

// Health check
app.get("/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        res.status(200).json({
            service: "appointment-service",
            status: "healthy",
            database: "connected"
        });
    } catch (error) {
        res.status(503).json({
            service: "appointment-service",
            status: "unhealthy",
            database: "disconnected"
        });
    }
});

// Book appointment
app.post("/appointments", authenticateToken, async (req, res) => {
    const validation = appointmentSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            error: "Invalid appointment details.",
            details: validation.error.issues
        });
    }

    const { doctorId, appointmentDate, reason } = validation.data;

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const doctor = await client.query(
            `SELECT id, consultation_fee
             FROM doctors
             WHERE id = $1 AND is_active = true
             FOR SHARE`,
            [doctorId]
        );

        if (doctor.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                error: "Doctor not found or unavailable."
            });
        }

        const appointment = await client.query(
            `INSERT INTO appointments
             (patient_id, doctor_id, appointment_date, reason, status)
             VALUES ($1, $2, $3, $4, 'PENDING')
             RETURNING *`,
            [
                req.user.sub,
                doctorId,
                appointmentDate,
                reason
            ]
        );

        await client.query("COMMIT");

        res.status(201).json({
            message: "Appointment request created.",
            appointment: appointment.rows[0]
        });

    } catch (error) {
        await client.query("ROLLBACK");

        console.error("Booking error:", error.message);

        res.status(500).json({
            error: "Unable to create appointment."
        });
    } finally {
        client.release();
    }
});

// View patient's appointments
app.get("/appointments/my", authenticateToken, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT a.id, a.appointment_date, a.reason, a.status,
                    d.name AS doctor_name,
                    d.specialty
             FROM appointments a
             JOIN doctors d ON d.id = a.doctor_id
             WHERE a.patient_id = $1
             ORDER BY a.appointment_date DESC`,
            [req.user.sub]
        );

        res.status(200).json({
            count: result.rows.length,
            appointments: result.rows
        });

    } catch (error) {
        console.error("Appointment retrieval error:", error.message);

        res.status(500).json({
            error: "Unable to retrieve appointments."
        });
    }
});

// Cancel patient's pending appointment
app.patch("/appointments/:id/cancel", authenticateToken, async (req, res) => {
    try {
        const result = await pool.query(
            `UPDATE appointments
             SET status = 'CANCELLED', updated_at = NOW()
             WHERE id = $1
             AND patient_id = $2
             AND status = 'PENDING'
             RETURNING *`,
            [req.params.id, req.user.sub]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Pending appointment not found."
            });
        }

        res.status(200).json({
            message: "Appointment cancelled.",
            appointment: result.rows[0]
        });

    } catch (error) {
        console.error("Cancellation error:", error.message);

        res.status(500).json({
            error: "Unable to cancel appointment."
        });
    }
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Appointment service running on port ${PORT}`);
});
