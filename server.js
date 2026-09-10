import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import { Boom } from "@hapi/boom";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
} from "@whiskeysockets/baileys";
import fs from "node:fs";
import path from "node:path";

const PORT = process.env.PORT || 3000;
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
const APP_URL = (process.env.APP_URL || "").replace(/\/$/, "");
const SESSIONS_DIR = process.env.SESSIONS_DIR || "./sessions";

const logger = pino({ level: "warn" });
const app = express();
app.use(express.json({ limit: "5mb" }));

/** botId -> { sock, status, qr, phone } */
const sessions = new Map();

function auth(req, res, next) {
  if (!BRIDGE_TOKEN) return res.status(500).json({ error: "BRIDGE_TOKEN орнатылмаған" });
  const header = req.headers["authorization"] || "";
  if (header !== `Bearer ${BRIDGE_TOKEN}`) return res.status(401).json({ error: "unauthorized" });
  next();
}

function state(botId) {
  if (!sessions.has(botId)) {
    sessions.set(botId, { sock: null, status: "disconnected", qr: null, phone: null });
  }
  return sessions.get(botId);
}

async function postToApp(botId, payload) {
  if (!APP_URL) return;
  try {
    await fetch(`${APP_URL}/api/public/bridge/webhook/${botId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-token": BRIDGE_TOKEN },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    logger.error({ e }, "webhook post failed");
  }
}

async function startSession(botId) {
  const s = state(botId);
  if (s.sock) return s;

  const dir = path.join(SESSIONS_DIR, botId);
  fs.mkdirSync(dir, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: authState,
    logger,
    printQRInTerminal: false,
    browser: ["Bot Constructor", "Chrome", "1.0.0"],
    syncFullHistory: false,
    // Staying permanently "online" is a bot tell; real phones go idle.
    markOnlineOnConnect: false,

  });
  s.sock = sock;
  s.status = "connecting";

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      s.qr = await QRCode.toDataURL(qr);
      s.status = "qr";
    }
    if (connection === "open") {
      s.status = "connected";
      s.qr = null;
      s.phone = (sock.user?.id || "").split(":")[0] || null;
    }
    if (connection === "close") {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      s.sock = null;
      if (code === DisconnectReason.loggedOut) {
        s.status = "disconnected";
        s.qr = null;
        s.phone = null;
        fs.rmSync(dir, { recursive: true, force: true });
      } else {
        s.status = "connecting";
        setTimeout(() => startSession(botId).catch(() => {}), 3000);
      }
    }
  });

  sock.ev.on("messages.upsert", async (ev) => {
    if (ev.type !== "notify") return;
    for (const m of ev.messages) {
      if (!m.message || m.key.fromMe) continue;
      const jid = m.key.remoteJid || "";
      if (jid.endsWith("@g.us") || jid === "status@broadcast") continue;
      // Preserve the exact address WhatsApp used for this chat. Newer accounts
      // can arrive as an @lid address; converting it to @s.whatsapp.net may
      // target an unrelated phone number.
      const chatId = jid;
      const msg = m.message;
      const text =
        msg.conversation ||
        msg.extendedTextMessage?.text ||
        msg.imageMessage?.caption ||
        msg.buttonsResponseMessage?.selectedButtonId ||
        msg.listResponseMessage?.title ||
        null;

      let audioBase64 = null;
      let audioMime = null;
      if (msg.audioMessage) {
        try {
          const buf = await downloadMediaMessage(m, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });
          audioBase64 = buf.toString("base64");
          audioMime = msg.audioMessage.mimetype || "audio/ogg";
        } catch (e) {
          logger.error({ e }, "audio download failed");
        }
      }

      logger.info({ botId, incomingJid: jid }, "incoming message");
      // Read the message a beat later, like a person picking up the phone.
      setTimeout(() => {
        sock.readMessages([m.key]).catch(() => {});
      }, 1000 + Math.floor(Math.random() * 3000));

      await postToApp(botId, {
        chatId,
        contactName: m.pushName || null,
        text,
        audioBase64,
        audioMime,
      });
    }
  });

  return s;
}

// ---------------------------------------------------------------------------
// Human-like sending
//
// WhatsApp bans numbers that behave like machines: instant answers, identical
// timing, one long message, no read receipts, no typing state, replies at 4am.
// Everything below shapes outgoing traffic to look like a person on a phone.
// ---------------------------------------------------------------------------

const HUMAN = {
  readDelay: [100, 250],          // short pause before marking the chat as read
  thinkDelay: [150, 400],         // keep presence natural without making customers wait
  typeCharMs: [5, 12],            // fast mobile typing simulation
  minTypeMs: 150,
  maxTypeMs: 1500,
  betweenChunks: [120, 300],      // short pause between separate bubbles
  chunkChars: 900,                // split longer answers into bubbles
  minGapPerChat: 100,
  globalMinGap: 150,
  // Reply-only bot (traffic comes from Click-to-WhatsApp ads), so the cap is a
  // burst guard, not a throttle: inbound-initiated chats are low ban risk.
  maxPerHour: 300,                // outgoing message cap per session

};

const rand = (min, max) => Math.floor(min + Math.random() * (max - min));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** botId -> { queue: Promise, lastSend: number, hourly: number[] } */
const sendState = new Map();

function sendMeta(botId) {
  if (!sendState.has(botId)) sendState.set(botId, { queue: Promise.resolve(), lastSend: 0, hourly: [] });
  return sendState.get(botId);
}

function splitIntoBubbles(text) {
  const trimmed = text.trim();
  if (trimmed.length <= HUMAN.chunkChars) return [trimmed];
  // Prefer line breaks (price lists use one product per line), then split any
  // oversized line so WhatsApp never receives a single giant bubble.
  const paragraphs = trimmed.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const bubbles = [];
  let current = "";
  for (const part of paragraphs) {
    if (part.length > HUMAN.chunkChars) {
      if (current) bubbles.push(current);
      current = "";
      for (let i = 0; i < part.length; i += HUMAN.chunkChars) {
        bubbles.push(part.slice(i, i + HUMAN.chunkChars));
      }
    } else if (!current) current = part;
    else if (current.length + part.length + 1 <= HUMAN.chunkChars) current += "\n" + part;
    else {
      bubbles.push(current);
      current = part;
    }
  }
  if (current) bubbles.push(current);
  // Never drop the tail of a long price list: if there are more pieces than we
  // want to send as separate bubbles, merge the remainder into the last ones.
  const MAX_BUBBLES = 40;
  if (bubbles.length > MAX_BUBBLES) {
    const head = bubbles.slice(0, MAX_BUBBLES - 1);
    head.push(bubbles.slice(MAX_BUBBLES - 1).join("\n"));
    return head;
  }
  return bubbles;
}

function typingDuration(text) {
  const ms = text.length * rand(HUMAN.typeCharMs[0], HUMAN.typeCharMs[1]);
  return Math.min(HUMAN.maxTypeMs, Math.max(HUMAN.minTypeMs, ms));
}

async function enqueueHumanSend(botId, jid, text, images = []) {
  const meta = sendMeta(botId);
  meta.queue = meta.queue.then(() => humanSend(botId, jid, text, images)).catch((e) => {
    logger.error({ e, botId }, "queued send failed");
  });
  return meta.queue;
}

async function fetchImage(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`image fetch ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function humanSend(botId, jid, text, images = []) {
  const s = state(botId);
  if (!s.sock || s.status !== "connected") throw new Error("session not connected");
  const meta = sendMeta(botId);

  // Hourly volume cap — sudden bursts are the classic ban trigger.
  const now = Date.now();
  meta.hourly = meta.hourly.filter((t) => now - t < 3600_000);
  if (meta.hourly.length >= HUMAN.maxPerHour) {
    logger.warn({ botId }, "hourly send cap reached, skipping");
    return;
  }

  const sinceLast = Date.now() - meta.lastSend;
  if (sinceLast < HUMAN.globalMinGap) await sleep(HUMAN.globalMinGap - sinceLast);

  const photos = (images || []).slice(0, 8);
  let caption = String(text || "").trim();
  const photosOnly = photos.length > 0 && !caption;

  // Photo-only replies go out immediately: there is nothing to "type".
  if (!photosOnly) {
    await sleep(rand(HUMAN.readDelay[0], HUMAN.readDelay[1]));
    try {
      await s.sock.sendPresenceUpdate("available", jid);
    } catch { /* presence is best-effort */ }
    await sleep(rand(HUMAN.thinkDelay[0], HUMAN.thinkDelay[1]));
  }

  if (photos.length) {
    // Download every photo at once instead of one-by-one.
    const buffers = await Promise.all(
      photos.map((url) => fetchImage(url).catch((e) => {
        logger.error({ e, url }, "image fetch failed");
        return null;
      })),
    );
    for (let i = 0; i < buffers.length; i++) {
      const buffer = buffers[i];
      if (!buffer) continue;
      try {
        const useCaption = i === 0 && caption && caption.length <= 900;
        await s.sock.sendMessage(jid, { image: buffer, ...(useCaption ? { caption } : {}) });
        if (useCaption) caption = "";
        meta.lastSend = Date.now();
        meta.hourly.push(meta.lastSend);
        if (i < buffers.length - 1) await sleep(rand(80, 180));
      } catch (e) {
        logger.error({ e, url: photos[i] }, "image send failed");
      }
    }
  }


  if (!caption) {
    await sleep(HUMAN.minGapPerChat);
    return;
  }

  const bubbles = splitIntoBubbles(caption);
  for (let i = 0; i < bubbles.length; i++) {
    const bubble = bubbles[i];
    try {
      await s.sock.sendPresenceUpdate("composing", jid);
    } catch { /* ignore */ }
    await sleep(typingDuration(bubble));
    try {
      await s.sock.sendPresenceUpdate("paused", jid);
    } catch { /* ignore */ }

    logger.info({ botId, outgoingJid: jid, bubble: i + 1, of: bubbles.length }, "sending reply");
    await s.sock.sendMessage(jid, { text: bubble });
    meta.lastSend = Date.now();
    meta.hourly.push(meta.lastSend);

    if (i < bubbles.length - 1) {
      await sleep(rand(HUMAN.betweenChunks[0], HUMAN.betweenChunks[1]));
    }
  }

  await sleep(HUMAN.minGapPerChat);
}

const BRIDGE_VERSION = "2026.08.31-fast-price";
app.get("/health", (_req, res) => res.json({ ok: true, version: BRIDGE_VERSION }));


app.get("/session/:botId/status", auth, async (req, res) => {
  const s = state(req.params.botId);
  res.json({ status: s.status, qr: s.qr, phone: s.phone });
});

app.post("/session/:botId/connect", auth, async (req, res) => {
  try {
    const s = await startSession(req.params.botId);
    // Give Baileys a moment to emit the QR code.
    for (let i = 0; i < 25 && !s.qr && s.status !== "connected"; i++) {
      await new Promise((r) => setTimeout(r, 400));
    }
    res.json({ status: s.status, qr: s.qr, phone: s.phone });
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/session/:botId/send", auth, async (req, res) => {
  const { chatId, text, images } = req.body || {};
  const photos = Array.isArray(images) ? images.filter((u) => typeof u === "string" && u) : [];
  if (!chatId || (!text && !photos.length)) {
    return res.status(400).json({ error: "chatId және text/images қажет" });
  }
  const s = state(req.params.botId);
  if (!s.sock || s.status !== "connected") {
    return res.status(409).json({ error: "сессия қосылмаған" });
  }
  // Reject up front when the burst guard is full, otherwise the app would
  // record a reply that this bridge silently drops in the background.
  const meta = sendMeta(req.params.botId);
  const now = Date.now();
  meta.hourly = meta.hourly.filter((t) => now - t < 3600_000);
  if (meta.hourly.length >= HUMAN.maxPerHour) {
    return res.status(429).json({ error: "бридждің сағаттық лимиті толды" });
  }
  const jid = String(chatId).includes("@") ? String(chatId) : `${chatId}@s.whatsapp.net`;
  // Reply the way a person would: read the chat, think, type, send in pieces.
  // Answering instantly and in one blob is the strongest bot signal WhatsApp
  // looks at, so the actual delivery happens off the request cycle.
  res.json({ ok: true, queued: true });

  enqueueHumanSend(req.params.botId, jid, String(text || ""), photos).catch((e) =>
    logger.error({ e }, "human send failed"),
  );
});


app.post("/session/:botId/logout", auth, async (req, res) => {
  const botId = req.params.botId;
  const s = state(botId);
  try {
    if (s.sock) await s.sock.logout();
  } catch {
    /* ignore */
  }
  s.sock = null;
  s.status = "disconnected";
  s.qr = null;
  s.phone = null;
  fs.rmSync(path.join(SESSIONS_DIR, botId), { recursive: true, force: true });
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`WhatsApp bridge listening on ${PORT}`));
