require('dotenv').config(); // Load local environment variables from .env if present

const express = require('express');
const cors = require('cors');
const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

const PORT = process.env.PORT || 3000;

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.text({ type: 'text/plain' }));

// =========================================================================
// FIREBASE CLOUD FIRESTORE CONFIGURATION
// =========================================================================
let serviceAccount;

if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    // Read credentials from environment variables (Production / Render / Railway)
    const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT;
    serviceAccount = typeof rawKey === 'string' ? JSON.parse(rawKey) : rawKey;
    if (serviceAccount.private_key) {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }
} else {
    // Fallback to local file for offline / development testing
    serviceAccount = require('./firebase-service-account.json');
}

initializeApp({
    credential: cert(serviceAccount)
});

const firestore = getFirestore();
const studentsCollection = firestore.collection('students');

// Global in-memory real-time player tracking instance
const activePlayers = {};

// =========================================================================
// ROOM CODE ALLOCATION MAPPING (STU_001 TO STU_060)
// =========================================================================
function getAssignedRoomCode(studentNumber) {
    const numericId = parseInt(studentNumber.replace(/\D/g, ""), 10);
    if (isNaN(numericId)) return null;

    if (numericId >= 1 && numericId <= 10) return 'ROOM1';
    if (numericId >= 11 && numericId <= 20) return 'ROOM2';
    if (numericId >= 21 && numericId <= 30) return 'ROOM3';
    if (numericId >= 31 && numericId <= 40) return 'ROOM4';
    if (numericId >= 41 && numericId <= 50) return 'ROOM5';
    if (numericId >= 51 && numericId <= 60) return 'ROOM6';
    
    return null; // Out of authorized range
}

app.get('/api/config', (req, res) => {
    res.json({ status: "online" });
});

// --- MULTIPLAYER CONNECTION LOGGING ---
app.get('/game.html', (req, res, next) => {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    console.log(`\n[ACCESS] game.html opened by a separate browser window!`);
    console.log(`[IP Address] ${ip}`);
    console.log(`[Timestamp]  ${new Date().toLocaleTimeString()}\n`);
    next();
});

app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'game.html'));
});

// =========================================================================
// CLOUD AUTHENTICATION & SEEDING ROUTE (EXPLICIT 3-MODULE SCHEMA)
// =========================================================================
app.post('/api/auth', async (req, res) => {
    const { studentNumber } = req.body;
    if (!studentNumber) return res.status(400).json({ error: "Identification argument expected." });

    const normalizedKey = studentNumber.trim().toUpperCase();
    const assignedRoom = getAssignedRoomCode(normalizedKey);

    if (!assignedRoom) {
        return res.status(403).json({
            authenticated: false,
            error: `Access Denied: ${normalizedKey} falls outside the authorized range (STU_001 to STU_060).`
        });
    }

    const studentDocRef = studentsCollection.doc(normalizedKey);

    try {
        const doc = await studentDocRef.get();

        if (doc.exists) {
            console.log(`[CLOUD AUTH] ${normalizedKey} authenticated -> Assigned Room: ${assignedRoom}`);
            res.json({ authenticated: true, assignedRoom, data: doc.data() });
        } else {
            const newRecord = {
                student_number: normalizedKey,
                safe_score: 0,
                savvy_score: 0,
                social_score: 0,
                safe_completed: 0,
                savvy_completed: 0,
                social_completed: 0,
                last_active: FieldValue.serverTimestamp()
            };

            await studentDocRef.set(newRecord);
            console.log(`[CLOUD AUTH] Created new Firestore document for ${normalizedKey}`);
            res.json({ authenticated: true, assignedRoom, data: newRecord });
        }
    } catch (err) {
        console.error(`[CLOUD AUTH ERROR]:`, err.message);
        res.status(500).json({ error: "Cloud database synchronization failed." });
    }
});

// =========================================================================
// TEACHER RECORDS FETCH ROUTE (FIREBASE CLOUD READ)
// =========================================================================
app.get('/api/teacher/records', async (req, res) => {
    try {
        const snapshot = await studentsCollection.get();
        const players = [];

        snapshot.forEach(doc => {
            const data = doc.data();
            if (data.last_active && typeof data.last_active.toDate === 'function') {
                data.last_active = data.last_active.toDate().toISOString();
            }
            players.push(data);
        });

        // Sort by student_number ascending
        players.sort((a, b) => (a.student_number || '').localeCompare(b.student_number || ''));

        res.json({ success: true, players });
    } catch (err) {
        console.error(`[TEACHER FETCH ERROR]:`, err.message);
        res.status(500).json({ error: "Failed to retrieve student records from cloud." });
    }
});

// =========================================================================
// AUTOMATIC CLOUD-BASED PROGRESSION ROUTING ON ROOM ENTRANCE
// =========================================================================
app.post('/api/multiplayer/join-room', async (req, res) => {
    const { studentNumber, roomId } = req.body;
    if (!studentNumber) {
        return res.status(400).json({ error: "Missing identity parameters." });
    }

    const normalizedId = studentNumber.trim().toUpperCase();
    const assignedRoom = getAssignedRoomCode(normalizedId);

    if (!assignedRoom) {
        return res.status(403).json({
            success: false,
            error: `Access Denied: Student number ${normalizedId} is out of bounds.`
        });
    }

    let calculatedRoomId = roomId ? roomId.toLowerCase() : 'room1';

    try {
        const doc = await studentsCollection.doc(normalizedId).get();
        if (doc.exists) {
            const record = doc.data();
            const safe = record.safe_score || record.Safe_score || record.SAFE_SCORE || 0;
            const savvy = record.savvy_score || record.Savvy_score || record.SAVVY_SCORE || 0;
            const social = record.social_score || record.Social_score || record.SOCIAL_SCORE || 0;
            const totalScore = safe + savvy + social;

            if (totalScore >= 60) {
                calculatedRoomId = 'room3';
            } else if (totalScore >= 30) {
                calculatedRoomId = 'room2';
            } else {
                calculatedRoomId = 'room1';
            }

            console.log(`[SPAWN ROUTER] Student #${normalizedId} (Total Score: ${totalScore}) -> Routed to: ${calculatedRoomId}`);
        } else {
            console.log(`[SPAWN ROUTER] No cloud record found yet for ${normalizedId}. Defaulting spawn to room1.`);
            calculatedRoomId = 'room1';
        }
    } catch (err) {
        console.error(`[CLOUD ROOM ROUTE ERROR]:`, err.message);
        calculatedRoomId = 'room1';
    }

    // --- OVERRIDE GHOST SESSIONS SAFELY ---
    if (activePlayers[normalizedId]) {
        if (activePlayers[normalizedId].isInactive || (Date.now() - activePlayers[normalizedId].lastPing > 15000)) {
            console.log(`[ROOM MANAGER] Evicting stale session ghost for Student #${normalizedId}.`);
            delete activePlayers[normalizedId];
        } else {
            console.log(`[CONCURRENCY REJECTION] Student #${normalizedId} is truly active.`);
            return res.status(409).json({
                success: false,
                error: `Access Denied: Student number ${normalizedId} is already active in a running session.`
            });
        }
    }

    // --- INITIALIZE MEMORY BLOCK ---
    activePlayers[normalizedId] = {
        studentNumber: studentNumber,
        roomCode: assignedRoom,
        roomId: calculatedRoomId,
        x: null,
        y: null,
        angle: 0,
        moving: false,
        animStep: 0,
        lastPing: Date.now(),
        isInactive: false
    };

    console.log(`[ROOM MATCH] Student #${studentNumber} initialized inside Room Group: ${assignedRoom} (Zone: ${calculatedRoomId})`);
    res.json({ success: true, roomCode: assignedRoom, roomId: calculatedRoomId });
});

// =========================================================================
// REAL-TIME MULTIPLAYER TELEMETRY SYNC
// =========================================================================
app.post('/api/multiplayer/sync', (req, res) => {
    const { studentNumber, roomId, x, y, angle, moving, animStep, isInactive } = req.body;

    if (!studentNumber) {
        return res.status(400).json({ error: "Missing required tracking session keys" });
    }

    const normalizedId = studentNumber.trim().toUpperCase();
    const assignedRoom = getAssignedRoomCode(normalizedId);
    const activeRoomId = roomId || 'room1';

    if (!assignedRoom) {
        return res.status(403).json({ error: "Invalid identity range for synchronization." });
    }

    if (activePlayers[normalizedId]) {
        activePlayers[normalizedId].x = x;
        activePlayers[normalizedId].y = y;
        activePlayers[normalizedId].angle = angle;
        activePlayers[normalizedId].moving = moving;
        activePlayers[normalizedId].animStep = animStep;
        activePlayers[normalizedId].roomId = activeRoomId;
        activePlayers[normalizedId].roomCode = assignedRoom;
        activePlayers[normalizedId].lastPing = Date.now();

        if (typeof isInactive !== 'undefined') {
            activePlayers[normalizedId].isInactive = isInactive;
        }
    } else {
        activePlayers[normalizedId] = {
            studentNumber: studentNumber,
            roomCode: assignedRoom,
            roomId: activeRoomId,
            x, y, angle, moving, animStep,
            lastPing: Date.now(),
            isInactive: isInactive || false
        };
    }

    const peerPlayers = {};
    Object.keys(activePlayers).forEach(id => {
        if (
            activePlayers[id].studentNumber !== studentNumber &&
            activePlayers[id].roomCode === assignedRoom &&
            activePlayers[id].roomId === activeRoomId &&
            activePlayers[id].x !== null
        ) {
            peerPlayers[id] = activePlayers[id];
        }
    });

    res.json({ players: peerPlayers });
});

// =========================================================================
// MULTIPLAYER CONNECTION TERMINATION (IMMEDIATE DEPARTURE)
// =========================================================================
app.post('/api/multiplayer/leave', (req, res) => {
    let payload = req.body;
    if (typeof payload === 'string') {
        try {
            payload = JSON.parse(payload);
        } catch (e) {
            // Fallback if formatting fails during fast teardown
        }
    }

    const { studentNumber } = payload || {};
    if (!studentNumber) return res.status(400).json({ error: "Missing identity sequence argument." });

    const normalizedId = studentNumber.trim().toUpperCase();

    if (activePlayers[normalizedId]) {
        console.log(`\n===================================================`);
        console.log(`[MULTIPLAYER DISCONNECT] 🚪 Student #${normalizedId} left the game!`);
        console.log(`[Timestamp]   ${new Date().toLocaleTimeString()}`);
        console.log(`===================================================\n`);

        delete activePlayers[normalizedId];
    }

    res.json({ success: true });
});

// =========================================================================
// ATOMIC CLOUD PROGRESS SAVING ROUTE (FIREBASE CLOUD WRITE)
// =========================================================================
app.post('/api/save-progress', async (req, res) => {
    const { studentNumber, module, score, completed } = req.body;

    if (!studentNumber || !module) {
        return res.status(400).json({ error: "Missing progress tracking keys." });
    }

    const normalizedKey = studentNumber.trim().toUpperCase();
    const normalizedModule = module.trim().toLowerCase();
    const studentDocRef = studentsCollection.doc(normalizedKey);

    try {
        await studentDocRef.set({
            [`${normalizedModule}_score`]: FieldValue.increment(score),
            [`${normalizedModule}_completed`]: completed ? 1 : 0,
            last_active: FieldValue.serverTimestamp()
        }, { merge: true });

        console.log(`[CLOUD PROGRESS RECORDED]: Added ${score} points to ${normalizedModule}_score for Student #${studentNumber}.`);
        res.json({ success: true, changes: 1 });
    } catch (err) {
        console.error(`[CLOUD PROGRESS SAVE ERROR]:`, err.message);
        res.status(500).json({ error: "Failed to persist score matrix to cloud buckets." });
    }
});

// --- Timeout Stale Active Players ---
setInterval(() => {
    const now = Date.now();
    Object.keys(activePlayers).forEach(id => {
        if (activePlayers[id].isInactive) {
            return;
        }
        if (now - activePlayers[id].lastPing > 45000) {
            console.log(`[MULTIPLAYER TIMEOUT] Student #${id} dropped due to connection loss.`);
            delete activePlayers[id];
        }
    });
}, 10000);

app.listen(PORT, () => {
    console.log(`[GAME SERVER] Running on port ${PORT} managing ROOM1 through ROOM6 using Cloud Firestore.`);
});