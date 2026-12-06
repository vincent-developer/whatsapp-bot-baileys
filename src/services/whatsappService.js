import fs from 'fs';
import path from 'path';
import { formatJid, toPnJid } from '../utils/jid.js';

let sockInstance = null;

function documentMetaFromPath(filepath) {
  const fileName = path.basename(filepath);
  const ext = path.extname(filepath).toLowerCase();

  if (ext === '.pdf') {
    return { mimetype: 'application/pdf', fileName };
  }

  if (ext === '.docx') {
    return {
      mimetype:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileName,
    };
  }

  return { mimetype: 'application/octet-stream', fileName };
}

export function setSocketInstance(sock) {
  sockInstance = sock;
}

export function getSocketInstance() {
  return sockInstance;
}

/**
 * Resolve a digits-only phone number or PN JID to the preferred LID send target.
 * Falls back to the PN JID when no mapping is available yet.
 * @param {string} target digits or JID
 * @returns {Promise<string>}
 */
export async function resolveSendJid(target) {
  if (!sockInstance) throw new Error('WhatsApp socket not initialized');

  const jid = formatJid(target);
  if (!jid.endsWith('@s.whatsapp.net')) {
    return jid;
  }

  try {
    // Validate the number and warm LID mapping caches when possible.
    if (typeof sockInstance.onWhatsApp === 'function') {
      await sockInstance.onWhatsApp(jid);
    }

    const lidMapping = sockInstance.signalRepository?.lidMapping;
    if (lidMapping?.getLIDForPN) {
      const lid = await lidMapping.getLIDForPN(jid);
      if (lid) return lid;
    }
  } catch (error) {
    console.warn('⚠️ PN→LID resolve failed, falling back to PN JID:', error.message);
  }

  return jid;
}

/**
 * Convenience helper for HTTP API digit numbers.
 * @param {string} number digits only
 * @returns {Promise<string>}
 */
export async function resolvePhoneNumberToSendJid(number) {
  return resolveSendJid(toPnJid(number));
}

export async function sendTextMessage(target, text) {
  if (!sockInstance) throw new Error('WhatsApp socket not initialized');

  const jid = formatJid(target);

  try {
    return await sockInstance.sendMessage(jid, { text });
  } catch (error) {
    console.error('❌ Failed to send text message:', error.message);
    throw error;
  }
}

export async function sendDocument(phoneNumber, filepath, caption = '') {
  if (!sockInstance) throw new Error('WhatsApp socket not initialized');

  if (!fs.existsSync(filepath)) {
    throw new Error(`File not found: ${filepath}`);
  }

  const jid = formatJid(phoneNumber);

  try {
    const fileBuffer = fs.readFileSync(filepath);
    const { mimetype, fileName } = documentMetaFromPath(filepath);

    const payload = {
      document: fileBuffer,
      mimetype,
      fileName,
      caption: caption,
    };

    return await sockInstance.sendMessage(jid, payload);
  } catch (error) {
    console.error('❌ Failed to send document:', error.message);
    throw error;
  }
}
