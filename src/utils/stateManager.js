import { USER_STATE } from './constants.js';

class StateManager {
  constructor() {
    this.userStates = {};
    this.SESSION_TIMEOUT = 5 * 60 * 1000; // 5 minutes
  }

  /**
   * Look up state by primary JID, falling back to an alternate JID (PN/LID twin).
   * When found under the alternate key, migrate the entry onto the primary key.
   */
  getState(phoneNumber, altJid) {
    const state = this.#resolveEntry(phoneNumber, altJid);

    if (state && Date.now() - state.timestamp > this.SESSION_TIMEOUT) {
      this.setState(phoneNumber, USER_STATE.IDLE, altJid);
      return USER_STATE.IDLE;
    }

    return state?.state || USER_STATE.IDLE;
  }

  setState(phoneNumber, newState, altJid) {
    this.userStates[phoneNumber] = {
      state: newState,
      timestamp: Date.now(),
    };

    if (altJid && altJid !== phoneNumber) {
      delete this.userStates[altJid];
    }
  }

  clearState(phoneNumber, altJid) {
    delete this.userStates[phoneNumber];
    if (altJid && altJid !== phoneNumber) {
      delete this.userStates[altJid];
    }
  }

  getAllStates() {
    return this.userStates;
  }

  #resolveEntry(primaryJid, altJid) {
    if (this.userStates[primaryJid]) {
      return this.userStates[primaryJid];
    }

    if (altJid && this.userStates[altJid]) {
      this.userStates[primaryJid] = this.userStates[altJid];
      delete this.userStates[altJid];
      return this.userStates[primaryJid];
    }

    return undefined;
  }
}

export default new StateManager();
