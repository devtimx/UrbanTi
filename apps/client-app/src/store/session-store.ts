import { create } from 'zustand';
import { DEFAULT_TERMINAL_ID } from '@/app/container';
import { SEED_DISPATCHER_ID } from '@/db/seed';

const OPERATOR_KEY = 'urbanti.operator.v1';

function readStoredOperator(): string {
  try {
    return (typeof localStorage !== 'undefined' && localStorage.getItem(OPERATOR_KEY)) || SEED_DISPATCHER_ID;
  } catch {
    return SEED_DISPATCHER_ID;
  }
}

interface SessionState {
  operatorUserId: string;
  terminalId: string;
  setOperator(operatorUserId: string): void;
}

/** Ephemeral POS session: which cashier is operating this terminal. */
export const useSessionStore = create<SessionState>((set) => ({
  operatorUserId: readStoredOperator(),
  terminalId: DEFAULT_TERMINAL_ID,
  setOperator(operatorUserId) {
    try {
      localStorage.setItem(OPERATOR_KEY, operatorUserId);
    } catch {
      // Session still works for the current tab if storage is blocked.
    }
    set({ operatorUserId });
  },
}));
