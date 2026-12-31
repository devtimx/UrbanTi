import { create } from 'zustand';
import type { PassengerType } from '@urbanti/shared-domain';
import { generateUuidV7 } from '@/infra/uuidv7';

export type PosPaymentMethod = 'CASH' | 'CARD_TERMINAL' | 'TRANSFER';

export const MAX_SEATS_PER_SALE = 8;

interface PosCartState {
  tripId: string | null;
  originStopId: string | null;
  destinationStopId: string | null;
  passengerType: PassengerType;
  passengerName: string;
  passengerPhone: string;
  seatNumbers: number[];
  paymentMethod: PosPaymentMethod;
  cashReceivedInput: string;
  /** Stable across retries of an unchanged sale; rotated on every cart mutation. */
  idempotencyKey: string;
  selectTrip(tripId: string, originStopId: string | null, destinationStopId: string | null): void;
  setSegment(originStopId: string | null, destinationStopId: string | null): void;
  setPassengerType(passengerType: PassengerType): void;
  setPassengerName(name: string): void;
  setPassengerPhone(phone: string): void;
  toggleSeat(seatNumber: number): void;
  removeSeat(seatNumber: number): void;
  setPaymentMethod(method: PosPaymentMethod): void;
  setCashReceivedInput(value: string): void;
  clearSale(): void;
  resetForTrip(tripId: string, originStopId: string | null, destinationStopId: string | null): void;
}

const newKey = () => generateUuidV7();

export const usePosCart = create<PosCartState>((set) => ({
  tripId: null,
  originStopId: null,
  destinationStopId: null,
  passengerType: 'ADULT',
  passengerName: '',
  passengerPhone: '',
  seatNumbers: [],
  paymentMethod: 'CASH',
  cashReceivedInput: '',
  idempotencyKey: newKey(),

  selectTrip(tripId, originStopId, destinationStopId) {
    set({
      tripId,
      originStopId,
      destinationStopId,
      seatNumbers: [],
      cashReceivedInput: '',
      idempotencyKey: newKey(),
    });
  },

  setSegment(originStopId, destinationStopId) {
    set({ originStopId, destinationStopId, seatNumbers: [], cashReceivedInput: '', idempotencyKey: newKey() });
  },

  setPassengerType(passengerType) {
    set({ passengerType, idempotencyKey: newKey() });
  },

  setPassengerName(passengerName) {
    set({ passengerName, idempotencyKey: newKey() });
  },

  setPassengerPhone(passengerPhone) {
    set({ passengerPhone, idempotencyKey: newKey() });
  },

  toggleSeat(seatNumber) {
    set((state) => {
      if (state.seatNumbers.includes(seatNumber)) {
        return {
          seatNumbers: state.seatNumbers.filter((seat) => seat !== seatNumber),
          idempotencyKey: newKey(),
        };
      }
      if (state.seatNumbers.length >= MAX_SEATS_PER_SALE) return state;
      return {
        seatNumbers: [...state.seatNumbers, seatNumber].sort((a, b) => a - b),
        idempotencyKey: newKey(),
      };
    });
  },

  removeSeat(seatNumber) {
    set((state) => ({
      seatNumbers: state.seatNumbers.filter((seat) => seat !== seatNumber),
      idempotencyKey: newKey(),
    }));
  },

  setPaymentMethod(paymentMethod) {
    set({ paymentMethod, idempotencyKey: newKey() });
  },

  setCashReceivedInput(cashReceivedInput) {
    set({ cashReceivedInput, idempotencyKey: newKey() });
  },

  clearSale() {
    set((state) => ({
      seatNumbers: [],
      passengerName: '',
      passengerPhone: '',
      cashReceivedInput: '',
      idempotencyKey: newKey(),
      // Keep trip, segment, fare tier and payment method for the next quick sale.
      tripId: state.tripId,
      originStopId: state.originStopId,
      destinationStopId: state.destinationStopId,
      passengerType: state.passengerType,
      paymentMethod: state.paymentMethod,
    }));
  },

  resetForTrip(tripId, originStopId, destinationStopId) {
    set({
      tripId,
      originStopId,
      destinationStopId,
      seatNumbers: [],
      cashReceivedInput: '',
      idempotencyKey: newKey(),
    });
  },
}));
