
const express = require("express");
const helmet = require("helmet");
const axios = require("axios");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { Pool } = require("pg");
const { z } = require("zod");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3004;

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "10kb" }));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

// JWT authentication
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

// Health check
app.get("/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        res.status(200).json({
            service: "payment-service",
            status: "healthy",
            database: "connected",
            paymentMode: "MOCK"
        });
    } catch (error) {
        res.status(503).json({
            service: "payment-service",
            status: "unhealthy",
            database: "disconnected"
        });
    }
});

// Create mock payment order
app.post("/payments/create-order", authenticateToken, async (req, res) => {
    const schema = z.object({
        appointmentId: z.number().int().positive()
    });

    const validation = schema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            error: "Valid appointment ID is required."
        });
    }

    try {
        const result = await pool.query(
            `SELECT a.id, a.status, a.patient_id,
                    d.consultation_fee
             FROM appointments a
             JOIN doctors d ON d.id = a.doctor_id
             WHERE a.id = $1
             AND a.patient_id = $2
             AND a.status = 'PENDING'
             AND d.is_active = TRUE`,
            [validation.data.appointmentId, req.user.sub]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Pending appointment not found."
            });
        }

        const appointment = result.rows[0];
        const amount = Number(appointment.consultation_fee);

        if (!Number.isFinite(amount) || amount <= 0) {
            return res.status(400).json({
                error: "Invalid consultation fee."
            });
        }

        const orderId = `MOCK_ORDER_${crypto.randomUUID()}`;

        await pool.query(
            `INSERT INTO payments
             (appointment_id, patient_id, razorpay_order_id,
              amount, currency, status)
             VALUES ($1, $2, $3, $4, 'INR', 'CREATED')`,
            [
                appointment.id,
                req.user.sub,
                orderId,
                amount
            ]
        );

        res.status(201).json({
            message: "Mock payment order created.",
            orderId: orderId,
            appointmentId: appointment.id,
            amount: amount,
            currency: "INR",
            paymentStatus: "CREATED",
            paymentMode: "MOCK"
        });

    } catch (error) {
        console.error("Payment order error:", error.message);

        res.status(500).json({
            error: "Unable to create payment order."
        });
    }
});

// Simulate payment success or failure
app.post("/payments/simulate", authenticateToken, async (req, res) => {
    const schema = z.object({
        orderId: z.string().min(1),
        outcome: z.enum(["SUCCESS", "FAILED"])
    });

    const validation = schema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            error: "Valid order ID and payment outcome are required."
        });
    }

    const { orderId, outcome } = validation.data;
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const paymentResult = await client.query(
            `SELECT id, appointment_id, amount, status
             FROM payments
             WHERE razorpay_order_id = $1
             AND patient_id = $2
             FOR UPDATE`,
            [orderId, req.user.sub]
        );

        if (paymentResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                error: "Payment order not found."
            });
        }

        const payment = paymentResult.rows[0];

        if (payment.status !== "CREATED") {
            await client.query("ROLLBACK");
            return res.status(409).json({
                error: "Payment has already been processed."
            });
        }

        const appointmentResult = await client.query(
            `SELECT id, status
             FROM appointments
             WHERE id = $1
             AND patient_id = $2
             FOR UPDATE`,
            [payment.appointment_id, req.user.sub]
        );

        if (
            appointmentResult.rows.length === 0 ||
            appointmentResult.rows[0].status !== "PENDING"
        ) {
            await client.query("ROLLBACK");
            return res.status(409).json({
                error: "Appointment is not available for payment."
            });
        }

        // PAYMENT SUCCESS
        if (outcome === "SUCCESS") {
            const mockPaymentId = `MOCK_PAYMENT_${crypto.randomUUID()}`;

            await client.query(
                `UPDATE payments
                 SET razorpay_payment_id = $1,
                     status = 'PAID'
                 WHERE id = $2`,
                [mockPaymentId, payment.id]
            );

            await client.query(
                `UPDATE appointments
                 SET status = 'CONFIRMED',
                     updated_at = NOW()
                 WHERE id = $1`,
                [payment.appointment_id]
            );

            // Save payment and appointment changes first
            await client.query("COMMIT");

            // Call Notification Service
            let notificationStatus = "NOT_SENT";

            try {
                await axios.post(
                    `${process.env.NOTIFICATION_SERVICE_URL}/notifications/appointments/confirmation`,
                    {
                        appointmentId: payment.appointment_id
                    },
                    {
                        headers: {
                            Authorization: req.headers.authorization
                        },
                        timeout: 5000
                    }
                );

                notificationStatus = "MOCK_SENT";

            } catch (notificationError) {
                console.error(
                    "Notification failed:",
                    notificationError.response?.data ||
                    notificationError.message
                );
            }

            return res.status(200).json({
                message: "Mock payment successful. Appointment confirmed.",
                appointmentId: payment.appointment_id,
                amount: Number(payment.amount),
                paymentStatus: "PAID",
                appointmentStatus: "CONFIRMED",
                notificationStatus: notificationStatus,
                paymentMode: "MOCK"
            });
        }

        // PAYMENT FAILED
        await client.query(
            `UPDATE payments
             SET status = 'FAILED'
             WHERE id = $1`,
            [payment.id]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            message: "Mock payment failed.",
            appointmentId: payment.appointment_id,
            paymentStatus: "FAILED",
            appointmentStatus: "PENDING",
            paymentMode: "MOCK"
        });

    } catch (error) {
        await client.query("ROLLBACK");

        console.error("Payment simulation error:", error.message);

        res.status(500).json({
            error: "Unable to process mock payment."
        });
    } finally {
        client.release();
    }
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Payment service running on port ${PORT}`);
});
