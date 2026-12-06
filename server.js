import fs from "node:fs";
import express from "express";
import cors from "cors";
import qrcode from "qrcode-terminal";
import dotenv from "dotenv";
import {
  default as makeWASocket,
  useSqliteAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";
import {
  setSocketInstance,
  sendTextMessage,
  resolvePhoneNumberToSendJid
} from "./src/services/whatsappService.js";
import { handleIncomingMessage } from "./src/handlers/messageHandler.js";

dotenv.config();

const AUTH_DIR = "./auth";
const AUTH_DB_PATH = `${AUTH_DIR}/auth.db`;
const app = express();
app.use(express.json());
app.use(cors());

let sock;
let authClose;
let waReady = false;
let starting = false;

/**
 * Bearer Token Middleware for API security
 */
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.split(" ")[1];

  if (!token) {
    return res.status(401).json({
      success: false,
      error: "Access denied. No token provided."
    });
  }

  if (token !== process.env.API_BEARER_TOKEN) {
    return res.status(403).json({
      success: false,
      error: "Invalid token."
    });
  }

  next();
};

async function cleanupSocket() {
  waReady = false;
  setSocketInstance(null);

  if (sock) {
    try {
      await sock.destroy?.();
    } catch {
      // ignore teardown races
    }
    sock = undefined;
  }

  if (authClose) {
    try {
      await authClose();
    } catch {
      // ignore close errors during restart
    }
    authClose = undefined;
  }
}

/**
 * Initialize WhatsApp connection with Baileys 7.x lifecycle.
 * Built-in reconnect handles transient closes; we only recreate after logout/fatal.
 */
async function startWhatsApp() {
  if (starting) return;
  starting = true;

  try {
    await cleanupSocket();

    fs.mkdirSync(AUTH_DIR, { recursive: true });
    // Baileys 7.1.0: useSqliteAuthState({ dbPath }) + optional peer better-sqlite3
    const { state, saveCreds, close } = await useSqliteAuthState({
      dbPath: AUTH_DB_PATH
    });
    authClose = close;

    // Prefer Baileys' shipped WA Web version (do not fetchLatestWaWebVersion on connect).
    sock = makeWASocket({
      auth: state,
      autoConnect: false
    });

    setSocketInstance(sock);
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type === "notify") {
        for (const message of messages) {
          if (message.key.fromMe) continue;
          await handleIncomingMessage(message);
        }
      }
    });

    sock.ev.on("connection.update", (update) => {
      const { connection, qr, lastDisconnect } = update;

      if (qr) {
        console.log("📌 New QR Code generated. Please scan:");
        qrcode.generate(qr, { small: true });
      }

      if (connection === "open") {
        waReady = true;
        console.log("✅ WhatsApp connection established");
      }

      if (connection === "close") {
        waReady = false;
        const reason = lastDisconnect?.error?.output?.statusCode;

        if (reason === DisconnectReason.loggedOut) {
          console.error(
            "❌ Session expired / logged out. Delete the 'auth' folder (or Docker volume) and restart to re-scan QR."
          );
          cleanupSocket().catch((err) => {
            console.error("Failed to cleanup after logout:", err.message);
          });
          return;
        }

        // Baileys 7.x auto-reconnects for transient disconnects when using autoConnect:false + connect().
        console.log("🔄 Connection closed. Waiting for Baileys auto-reconnect...");
      }
    });

    await sock.connect();
  } catch (error) {
    console.error("❌ Failed to start WhatsApp:", error.message);
    await cleanupSocket();
    // Retry after delay for cold-start / auth open failures (not stacked listeners).
    setTimeout(() => {
      startWhatsApp().catch((err) => {
        console.error("❌ WhatsApp restart failed:", err.message);
      });
    }, 5000);
  } finally {
    starting = false;
  }
}

/**
 * Public Route: Health Check
 */
app.get("/status", (req, res) => {
  res.json({
    connected: waReady,
    whatsapp_status: waReady ? "READY" : "NOT CONNECTED",
    timestamp: new Date().toISOString()
  });
});

/**
 * Protected Route: Send Text Message
 * External contract unchanged: digits-only `number`, same JSON responses.
 * Internally resolves PN → LID before send when mapping is available.
 */
app.post("/send-message", authenticateToken, async (req, res) => {
  if (!waReady) {
    return res.status(503).json({
      success: false,
      error: "WhatsApp session is not connected."
    });
  }

  const { number, message } = req.body;

  if (!number || !message) {
    return res.status(400).json({
      success: false,
      error: "Number and message are required."
    });
  }

  if (!/^\d+$/.test(number)) {
    return res.status(400).json({
      success: false,
      error: "Phone number must contain digits only."
    });
  }

  try {
    const jid = await resolvePhoneNumberToSendJid(number);
    await sendTextMessage(jid, message);

    res.json({
      success: true,
      to: number,
      text: message
    });
  } catch (err) {
    console.error("❌ Error sending message:", err.message);
    res.status(500).json({
      success: false,
      error: "Failed to send message."
    });
  }
});

/**
 * Bootstrap Application
 */
if (!process.env.API_BEARER_TOKEN) {
  console.error("❌ API_BEARER_TOKEN is missing in .env file");
  process.exit(1);
}

const PORT = process.env.PORT || 3000;
startWhatsApp();

app.listen(PORT, () => {
  console.log(`🌍 Server active on port ${PORT}`);
});
