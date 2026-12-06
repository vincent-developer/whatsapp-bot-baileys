import stateManager from '../utils/stateManager.js';
import { COMMANDS, USER_STATE, MESSAGES } from '../utils/constants.js';
import { sendTextMessage, sendDocument } from '../services/whatsappService.js';
import { generateDocx, cleanupTempFile } from '../services/docxGenerator.js';
import {
  validateScribdUrl,
  downloadScribdToTemp,
} from '../services/scribdService.js';
import { isDirectUserJid, resolveDirectChatIds } from '../utils/jid.js';

/**
 * Main handler for incoming WhatsApp messages
 */
export async function handleIncomingMessage(message) {
  try {
    const { replyJid, stateJid, altJid } = resolveDirectChatIds(message.key);

    // Ignore groups, broadcasts, and non-user chats
    if (!isDirectUserJid(replyJid)) return;

    // Extract message text from various possible structures
    const messageText = (
      message.message?.conversation ||
      message.message?.extendedTextMessage?.text ||
      ''
    ).trim();

    // Get current user interaction state (LID-preferred key with PN fallback)
    const currentState = stateManager.getState(stateJid, altJid);
    const command = messageText.toLowerCase();

    // --- Global Commands ---

    if (command === COMMANDS.CANCEL) {
      stateManager.setState(stateJid, USER_STATE.IDLE, altJid);
      await sendTextMessage(replyJid, MESSAGES.CANCELLED);
      return;
    }

    if (command === COMMANDS.HELP) {
      await sendTextMessage(replyJid, MESSAGES.HELP);
      return;
    }

    if (command === COMMANDS.CONVERT) {
      stateManager.setState(stateJid, USER_STATE.WAITING_FOR_TEXT, altJid);
      await sendTextMessage(replyJid, MESSAGES.ASK_TEXT);
      return;
    }

    if (command === COMMANDS.SCRIBD) {
      stateManager.setState(stateJid, USER_STATE.WAITING_FOR_SCRIBD_URL, altJid);
      await sendTextMessage(replyJid, MESSAGES.ASK_SCRIBD_URL);
      return;
    }

    // --- State-based Logic ---

    if (currentState === USER_STATE.WAITING_FOR_TEXT) {
      if (!messageText) {
        await sendTextMessage(replyJid, 'Text cannot be empty. Please send valid text.');
        return;
      }

      await sendTextMessage(replyJid, MESSAGES.PROCESSING);

      const result = await generateDocx(messageText);

      try {
        if (result.success) {
          await sendDocument(replyJid, result.filepath, MESSAGES.SUCCESS);
        } else {
          await sendTextMessage(replyJid, MESSAGES.ERROR);
        }
      } finally {
        if (result.filepath) cleanupTempFile(result.filepath);
        stateManager.setState(stateJid, USER_STATE.IDLE, altJid);
      }
      return;
    }

    if (currentState === USER_STATE.WAITING_FOR_SCRIBD_URL) {
      if (!messageText || !validateScribdUrl(messageText)) {
        await sendTextMessage(replyJid, MESSAGES.INVALID_SCRIBD_URL);
        return;
      }

      await sendTextMessage(replyJid, MESSAGES.PROCESSING_SCRIBD);

      let result;
      try {
        result = await downloadScribdToTemp(messageText);

        if (result.success) {
          await sendDocument(replyJid, result.filepath, MESSAGES.SUCCESS_SCRIBD);
        } else {
          await sendTextMessage(replyJid, MESSAGES.ERROR_SCRIBD);
        }
      } catch (error) {
        console.error('Scribd flow error:', error.message);
        await sendTextMessage(replyJid, MESSAGES.ERROR_SCRIBD);
      } finally {
        if (result?.filepath) cleanupTempFile(result.filepath);
        stateManager.setState(stateJid, USER_STATE.IDLE, altJid);
      }
      return;
    }

    // Default response for unknown commands in IDLE state
    if (currentState === USER_STATE.IDLE) {
      //for now disabled because will spam whoever chat on that whatsapp
      // await sendTextMessage(replyJid, MESSAGES.WELCOME);
    }
  } catch (error) {
    console.error('Critical error in handleIncomingMessage:', error.message);
  }
}
