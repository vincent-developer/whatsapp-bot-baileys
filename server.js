import fs from "node:fs";
import path from "node:path";
import express from "express";
import cors from "cors";
import qrcodeTerminal from "qrcode-terminal";
import QRCode from "qrcode";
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
app.use(express.urlencoded({ extended: false }));
app.use(cors());

let sock;
let authClose;
let waReady = false;
let starting = false;
let awaitingQr = false;
let latestQr = null;
let bootId = 0;
let debugRunId = "post-fix-status";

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

// #region agent log
function dbgLog(hypothesisId, location, message, data = {}) {
  const payload = {
    sessionId: "9c5e5f",
    runId: debugRunId,
    hypothesisId,
    location,
    message,
    data,
    timestamp: Date.now()
  };
  const line = `${JSON.stringify(payload)}\n`;
  try {
    fs.appendFileSync(path.join(AUTH_DIR, "debug-9c5e5f.log"), line);
  } catch {
    // auth dir may not exist yet
  }
  try {
    fs.mkdirSync(".cursor", { recursive: true });
    fs.appendFileSync(".cursor/debug-9c5e5f.log", line);
  } catch {
    // container may not have writable .cursor
  }
  fetch("http://host.docker.internal:7900/ingest/65da3d3e-fd36-4871-882c-64b7db280ee4", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Debug-Session-Id": "9c5e5f"
    },
    body: JSON.stringify(payload)
  }).catch(() => {});
  fetch("http://127.0.0.1:7900/ingest/65da3d3e-fd36-4871-882c-64b7db280ee4", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Debug-Session-Id": "9c5e5f"
    },
    body: JSON.stringify(payload)
  }).catch(() => {});
}
// #endregion

async function cleanupSocket() {
  // #region agent log
  dbgLog("B", "server.js:cleanupSocket:entry", "cleanupSocket start", {
    hasSock: !!sock,
    hasAuthClose: !!authClose,
    waReady,
    starting
  });
  // #endregion
  waReady = false;
  setSocketInstance(null);

  if (sock) {
    try {
      // #region agent log
      dbgLog("B", "server.js:cleanupSocket:beforeDestroy", "await sock.destroy begin");
      // #endregion
      await sock.destroy?.();
      // #region agent log
      dbgLog("B", "server.js:cleanupSocket:afterDestroy", "await sock.destroy done");
      // #endregion
    } catch (err) {
      // #region agent log
      dbgLog("B", "server.js:cleanupSocket:destroyError", "destroy error", {
        error: err?.message
      });
      // #endregion
    }
    sock = undefined;
  }

  if (authClose) {
    try {
      // #region agent log
      dbgLog("B", "server.js:cleanupSocket:beforeAuthClose", "await authClose begin");
      // #endregion
      await authClose();
      // #region agent log
      dbgLog("B", "server.js:cleanupSocket:afterAuthClose", "await authClose done");
      // #endregion
    } catch (err) {
      // #region agent log
      dbgLog("B", "server.js:cleanupSocket:authCloseError", "authClose error", {
        error: err?.message
      });
      // #endregion
    }
    authClose = undefined;
  }
  // #region agent log
  dbgLog("B", "server.js:cleanupSocket:exit", "cleanupSocket done");
  // #endregion
}

function wipeAuthFiles() {
  latestQr = null;
  awaitingQr = true;

  if (!fs.existsSync(AUTH_DIR)) return;

  for (const name of fs.readdirSync(AUTH_DIR)) {
    if (name.startsWith("debug-")) continue;
    fs.rmSync(path.join(AUTH_DIR, name), { force: true });
  }
  // #region agent log
  dbgLog("E", "server.js:wipeAuthFiles", "auth files wiped", {
    remaining: fs.readdirSync(AUTH_DIR)
  });
  // #endregion
}

/**
 * Initialize WhatsApp connection with Baileys 7.x lifecycle.
 * Built-in reconnect handles transient closes; we only recreate after logout/fatal.
 */
async function startWhatsApp() {
  // #region agent log
  dbgLog("A", "server.js:startWhatsApp:entry", "startWhatsApp called", {
    starting,
    waReady,
    hasLatestQr: !!latestQr,
    bootId
  });
  // #endregion
  if (starting) {
    // #region agent log
    dbgLog("C", "server.js:startWhatsApp:earlyReturn", "blocked by starting flag");
    // #endregion
    return;
  }
  starting = true;
  const myBoot = ++bootId;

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
        latestQr = qr;
        awaitingQr = false;
        // #region agent log
        dbgLog("A", "server.js:connection.update:qr", "QR received", {
          waReady,
          starting,
          awaitingQr,
          myBoot,
          bootId
        });
        // #endregion
        console.log("📌 New QR Code generated. Please scan:");
        qrcodeTerminal.generate(qr, { small: true });
      }

      if (connection === "open") {
        waReady = true;
        latestQr = null;
        awaitingQr = false;
        // #region agent log
        dbgLog("A", "server.js:connection.update:open", "connection open / logged in");
        // #endregion
        console.log("✅ WhatsApp connection established");
      }

      if (connection === "close") {
        waReady = false;
        const reason = lastDisconnect?.error?.output?.statusCode;
        // #region agent log
        dbgLog("D", "server.js:connection.update:close", "connection close", {
          reason,
          loggedOut: reason === DisconnectReason.loggedOut
        });
        // #endregion

        if (reason === DisconnectReason.loggedOut) {
          latestQr = null;
          awaitingQr = false;
          console.error(
            "❌ Session expired / logged out. Open /dashboard and click Refresh QR to re-pair."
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

    // Baileys connect() resolves only after login — do not await it or HTTP/dashboard will hang on QR.
    // Show CONNECTING on dashboard until a QR arrives (or session opens).
    if (!waReady) awaitingQr = true;
    // #region agent log
    dbgLog("A", "server.js:startWhatsApp:beforeConnect", "sock.connect fire-and-forget", {
      myBoot,
      awaitingQr
    });
    // #endregion
    sock.connect().then(() => {
      // #region agent log
      dbgLog("A", "server.js:startWhatsApp:connectResolved", "connect resolved (logged in)", {
        myBoot,
        bootId,
        waReady
      });
      // #endregion
    }).catch((error) => {
      // #region agent log
      dbgLog("A", "server.js:startWhatsApp:connectError", "connect rejected", {
        error: error?.message,
        myBoot,
        bootId
      });
      // #endregion
      if (myBoot !== bootId) return;
      console.error("❌ WhatsApp connect failed:", error.message);
      setTimeout(() => {
        if (myBoot !== bootId) return;
        startWhatsApp().catch((err) => {
          console.error("❌ WhatsApp restart failed:", err.message);
        });
      }, 5000);
    });
  } catch (error) {
    // #region agent log
    dbgLog("A", "server.js:startWhatsApp:setupError", "startWhatsApp setup failed", {
      error: error?.message
    });
    // #endregion
    console.error("❌ Failed to start WhatsApp:", error.message);
    await cleanupSocket();
    setTimeout(() => {
      if (myBoot !== bootId) return;
      startWhatsApp().catch((err) => {
        console.error("❌ WhatsApp restart failed:", err.message);
      });
    }, 5000);
  } finally {
    starting = false;
    // #region agent log
    dbgLog("A", "server.js:startWhatsApp:finally", "startWhatsApp setup finished (connect may still be pending login)", {
      starting,
      waReady,
      hasLatestQr: !!latestQr,
      myBoot
    });
    // #endregion
  }
}

async function refreshPairingSession() {
  // #region agent log
  dbgLog("A", "server.js:refreshPairingSession:entry", "refresh begin");
  // #endregion
  bootId += 1; // invalidate in-flight connect retries from the previous socket
  awaitingQr = true;
  latestQr = null;
  await cleanupSocket();
  wipeAuthFiles();
  await startWhatsApp();
  // #region agent log
  dbgLog("A", "server.js:refreshPairingSession:exit", "refresh end (connect not awaited for login)", {
    waReady,
    hasLatestQr: !!latestQr,
    starting,
    awaitingQr
  });
  // #endregion
}

function dashboardStatusLabel() {
  if (waReady) return "READY";
  if (latestQr) return "WAITING FOR QR";
  if (starting || awaitingQr) return "CONNECTING";
  return "DISCONNECTED";
}

async function renderDashboardHtml() {
  const status = dashboardStatusLabel();
  let qrBlock = "<p>No QR yet. Click Refresh QR if you need to re-pair.</p>";

  if (waReady) {
    qrBlock = "<p>WhatsApp is connected. QR is hidden.</p>";
  } else if (latestQr) {
    const dataUrl = await QRCode.toDataURL(latestQr, { width: 320, margin: 2 });
    qrBlock = `<img src="${dataUrl}" alt="WhatsApp QR" width="320" height="320" />`;
  } else if (starting || awaitingQr) {
    qrBlock = "<p>Generating QR… please wait.</p>";
  }

  const autoRefresh =
    status === "READY"
      ? ""
      : '<meta http-equiv="refresh" content="2" />';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  ${autoRefresh}
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>WhatsApp QR</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 2rem auto; padding: 0 1rem; }
    .status { font-size: 1.25rem; font-weight: 600; margin-bottom: 1rem; }
    form { margin-top: 1.5rem; }
    button { font-size: 1rem; padding: 0.6rem 1rem; cursor: pointer; }
    img { display: block; margin: 1rem 0; }
  </style>
</head>
<body>
  <h1>WhatsApp</h1>
  <p class="status">Status: ${status}</p>
  ${qrBlock}
  <form method="POST" action="/dashboard">
    <button type="submit">Refresh QR</button>
  </form>
  <p style="color:#666;font-size:0.9rem;margin-top:1.5rem;">
    Refresh deletes local auth and starts a new pairing session.
  </p>
</body>
</html>`;
}

/**
 * Mini dashboard: status + QR + manual refresh (wipe auth + re-pair).
 * Intended for localhost / LAN / Tailscale only — no dashboard password.
 */
app.get("/dashboard", async (_req, res) => {
  try {
    res.type("html").send(await renderDashboardHtml());
  } catch (err) {
    console.error("❌ Dashboard render failed:", err.message);
    res.status(500).send("Failed to render dashboard.");
  }
});

app.post("/dashboard", async (_req, res) => {
  // #region agent log
  dbgLog("A", "server.js:POST /dashboard:entry", "Refresh QR clicked");
  // #endregion
  try {
    await refreshPairingSession();
    // #region agent log
    dbgLog("A", "server.js:POST /dashboard:beforeRedirect", "about to redirect", {
      waReady,
      hasLatestQr: !!latestQr,
      awaitingQr,
      status: dashboardStatusLabel()
    });
    // #endregion
    res.redirect(303, "/dashboard");
  } catch (err) {
    // #region agent log
    dbgLog("A", "server.js:POST /dashboard:error", "refresh failed", {
      error: err?.message
    });
    // #endregion
    console.error("❌ Dashboard refresh failed:", err.message);
    res.status(500).send("Failed to refresh pairing session.");
  }
});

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
  console.log(`📱 QR dashboard: http://localhost:${PORT}/dashboard`);
});
