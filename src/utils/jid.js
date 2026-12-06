import { isLidUser, isPnUser } from '@whiskeysockets/baileys';

/**
 * Build a phone-number JID from digits-only input.
 * @param {string} number
 * @returns {string}
 */
export function toPnJid(number) {
  if (typeof number !== 'string' || !/^\d+$/.test(number)) {
    throw new Error(`Invalid phone number: ${number}`);
  }
  return `${number}@s.whatsapp.net`;
}

/**
 * Normalize a send/reply target into a JID string.
 * Digits become PN JIDs; values that already contain `@` pass through.
 * @param {string} target
 * @returns {string}
 */
export function formatJid(target) {
  if (typeof target !== 'string') {
    throw new Error(`Invalid target type: ${typeof target}`);
  }

  if (target.includes('@')) return target;
  if (/^\d+$/.test(target)) return toPnJid(target);

  throw new Error(`Invalid target format: ${target}`);
}

/**
 * Resolve inbound DM addressing for LID + PN coexistence.
 * Prefer LID as the stable state key when available; always reply on remoteJid.
 *
 * @param {{ remoteJid?: string, remoteJidAlt?: string }} key
 * @returns {{ replyJid: string, stateJid: string, altJid?: string }}
 */
export function resolveDirectChatIds(key) {
  const remoteJid = key?.remoteJid;
  if (!remoteJid || typeof remoteJid !== 'string') {
    throw new Error('Message key is missing remoteJid');
  }

  const altJid = key?.remoteJidAlt;
  let stateJid = remoteJid;

  if (isLidUser(remoteJid)) {
    stateJid = remoteJid;
  } else if (isPnUser(remoteJid) && altJid && isLidUser(altJid)) {
    stateJid = altJid;
  } else if (altJid && isLidUser(altJid)) {
    stateJid = altJid;
  }

  const twinJid = [remoteJid, altJid].find((jid) => jid && jid !== stateJid);

  return {
    replyJid: remoteJid,
    stateJid,
    altJid: twinJid,
  };
}

/**
 * True for 1:1 user chats (PN or LID). Groups/broadcasts/newsletters are excluded.
 * @param {string} jid
 * @returns {boolean}
 */
export function isDirectUserJid(jid) {
  if (!jid || typeof jid !== 'string') return false;
  if (jid.includes('@g.us') || jid.includes('@broadcast') || jid.includes('@newsletter')) {
    return false;
  }
  return isPnUser(jid) || isLidUser(jid) || jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}
