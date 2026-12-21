
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const { Pool } = require("pg");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3002;

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "10kb" }));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

// Health check
app.get("/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        res.status(200).json({
            service: "doctor-service",
            status: "healthy",
            database: "connected"
        });
    } catch (error) {
        res.status(503).json({
            service: "doctor-service",
            status: "unhealthy",
            database: "disconnected"
        });
    }
});

// Get all doctors
app.get("/doctors", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, name, specialty, qualification,
                    experience_years, consultation_fee
             FROM doctors
             
             ORDER BY name`
        );

        res.status(200).json({
            count: result.rows.length,
            doctors: result.rows
        });
    } catch (error) {
        console.error("Doctor retrieval error:", error.message);

        res.status(500).json({
            error: "Unable to retrieve doctors."
        });
    }
});

// Get doctor by ID
app.get("/doctors/:id", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, name, specialty, qualification,
                    experience_years, consultation_fee
             FROM doctors
             WHERE id = $1 AND active = true`,
            [req.params.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Doctor not found."
            });
        }

        res.status(200).json({
            doctor: result.rows[0]
        });
    } catch (error) {
        console.error("Doctor lookup error:", error.message);

        res.status(500).json({
            error: "Unable to retrieve doctor."
        });
    }
});

// Search doctors by specialty
app.get("/specialties/:specialty/doctors", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, name, specialty, qualification,
                    experience_years, consultation_fee
             FROM doctors
             WHERE LOWER(specialty) = LOWER($1)
             AND active = true
             ORDER BY name`,
            [req.params.specialty]
        );

        res.status(200).json({
            count: result.rows.length,
            doctors: result.rows
        });
    } catch (error) {
        console.error("Specialty search error:", error.message);

        res.status(500).json({
            error: "Unable to search doctors."
        });
    }
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Doctor service running on port ${PORT}`);
});
