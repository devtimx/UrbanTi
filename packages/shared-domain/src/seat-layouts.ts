import { DomainError } from './errors';
import type { SeatLayout, SeatLayoutCell } from './types';

/**
 * Builds a visual van layout: row 0 is the driver row, followed by passenger
 * rows. Seats are numbered top-to-bottom, left-to-right starting at 1.
 */
export function createVanLayoutFromPassengerRows(input: {
  aisleAfterColumn: number;
  columns: number;
  passengerSeatRows: ReadonlyArray<ReadonlyArray<number | null>>;
}): SeatLayout {
  const { aisleAfterColumn, columns, passengerSeatRows } = input;
  if (columns < 1 || aisleAfterColumn < 0 || aisleAfterColumn > columns) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid van layout dimensions');
  }
  const cells: SeatLayoutCell[] = [];
  const rows = passengerSeatRows.length + 1;

  for (let column = 0; column < columns; column += 1) {
    cells.push({
      seatNumber: null,
      row: 0,
      column,
      kind: column === 0 ? 'DRIVER' : 'EMPTY',
    });
  }

  passengerSeatRows.forEach((rowSeats, rowOffset) => {
    if (rowSeats.length > columns) {
      throw new DomainError('VALIDATION_ERROR', 'Passenger row exceeds layout columns');
    }
    for (let column = 0; column < columns; column += 1) {
      const seatNumber = rowSeats[column] ?? null;
      cells.push({
        seatNumber,
        row: rowOffset + 1,
        column,
        kind: seatNumber === null ? 'EMPTY' : 'PASSENGER',
      });
    }
  });

  return { rows, columns, aisleAfterColumn, seats: cells };
}

/** Nissan Urvan style 15-passenger layout: driver + 5 rows x 3 seats. */
export function createUrvan15Layout(): SeatLayout {
  const rows = [
    [1, 2, 3],
    [4, 5, 6],
    [7, 8, 9],
    [10, 11, 12],
    [13, 14, 15],
  ];
  return createVanLayoutFromPassengerRows({ columns: 3, aisleAfterColumn: 1, passengerSeatRows: rows });
}

/** Sprinter style 19-passenger layout: driver + rows of 4/4/4/4/3 plus final 3. */
export function createSprinter19Layout(): SeatLayout {
  const rows = [
    [1, 2, 3, 4],
    [5, 6, 7, 8],
    [9, 10, 11, 12],
    [13, 14, 15, 16],
    [17, 18, 19, null],
  ];
  return createVanLayoutFromPassengerRows({ columns: 4, aisleAfterColumn: 2, passengerSeatRows: rows });
}

export function validateSeatLayout(layout: SeatLayout, totalSeats: number): string[] {
  const errors: string[] = [];
  const passenger = layout.seats.filter((seat) => seat.kind === 'PASSENGER');
  const numbers = passenger.map((seat) => seat.seatNumber);
  if (passenger.length !== totalSeats) {
    errors.push(`Layout has ${passenger.length} passenger seats but totalSeats is ${totalSeats}`);
  }
  const seen = new Set<number>();
  for (const number of numbers) {
    if (number === null || !Number.isInteger(number) || number < 1) {
      errors.push('Passenger seat has an invalid seat number');
      continue;
    }
    if (seen.has(number)) errors.push(`Duplicate seat number ${number}`);
    seen.add(number);
  }
  for (let n = 1; n <= totalSeats; n += 1) {
    if (!seen.has(n)) errors.push(`Missing seat number ${n}`);
  }
  for (const seat of layout.seats) {
    if (seat.row < 0 || seat.row >= layout.rows || seat.column < 0 || seat.column >= layout.columns) {
      errors.push(`Seat cell out of bounds at row ${seat.row}, column ${seat.column}`);
    }
  }
  return errors;
}

export function getPassengerSeatNumbers(layout: SeatLayout): number[] {
  return layout.seats
    .filter((cell) => cell.kind === 'PASSENGER' && cell.seatNumber !== null)
    .map((cell) => cell.seatNumber as number)
    .sort((a, b) => a - b);
}
