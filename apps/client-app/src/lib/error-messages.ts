import { isDomainError, type AppErrorCode } from '@urbanti/shared-domain';

const MESSAGES: Partial<Record<AppErrorCode, string>> = {
  VALIDATION_ERROR: 'Revisa los datos capturados: hay campos incompletos o con formato inválido.',
  SEAT_NOT_AVAILABLE_FOR_SEGMENT: 'El asiento ya fue ocupado en este tramo. Actualiza el mapa y elige otro.',
  SEAT_NOT_FOUND: 'El asiento seleccionado no existe en la unidad de esta corrida.',
  INVALID_SEGMENT: 'El tramo seleccionado no es válido para esta ruta.',
  SEGMENT_NOT_ALLOWED: 'Esta ruta solo vende el viaje completo origen-destino.',
  FARE_NOT_FOUND: 'No hay tarifa configurada para este tramo y tipo de pasajero.',
  SHIFT_NOT_OPEN: 'Debes abrir un turno de caja antes de vender boletos.',
  SHIFT_ALREADY_OPEN: 'Ya existe un turno abierto en esta terminal.',
  SHIFT_ALREADY_CLOSED: 'El turno ya fue cerrado.',
  TRIP_NOT_FOUND: 'La corrida ya no existe. Actualiza el tablero.',
  TRIP_NOT_BOOKABLE: 'La corrida no está disponible para venta.',
  TRIP_ALREADY_DEPARTED: 'La corrida ya salió; no se pueden vender boletos.',
  TRIP_CANCELLED: 'La corrida fue cancelada.',
  SALES_CLOSED_FOR_FIXED_SCHEDULE: 'La venta de esta corrida ya cerró (límite antes de salida).',
  INVALID_PAYMENT_AMOUNT: 'El efectivo recibido es menor al total a cobrar.',
  FORBIDDEN_ROLE: 'El operador seleccionado no tiene permiso para esta acción.',
  USER_INACTIVE: 'El operador está inactivo. Selecciona otro operador.',
  USER_NOT_FOUND: 'No se encontró el operador. Actualiza la sesión.',
  TENANT_MISMATCH: 'La operación no pertenece a esta empresa.',
  IDEMPOTENCY_KEY_CONFLICT: 'Esta venta ya se registró con datos distintos. Revisa el último boleto emitido.',
  FILL_CAPACITY_THRESHOLD_NOT_REACHED: 'La corrida aún no alcanza el cupo mínimo para salir.',
  INVALID_PIN: 'PIN incorrecto. Verifica tu clave e intenta de nuevo.',
  AUTH_LOCKED: 'Demasiados intentos fallidos. La terminal está bloqueada temporalmente; espera unos minutos.',
};

export function describeError(error: unknown): string {
  if (isDomainError(error)) {
    if (error.code === 'VALIDATION_ERROR' && Array.isArray(error.details?.issues)) {
      const issues = error.details.issues as Array<{ message?: string }>;
      const first = issues.find((issue) => typeof issue.message === 'string')?.message;
      if (first && error.message === 'Invalid input') {
        return `${MESSAGES.VALIDATION_ERROR ?? 'Datos inválidos'} (${translateZodMessage(first)})`;
      }
    }
    if (error.code === 'INVALID_PIN' && typeof error.details?.remainingAttempts === 'number') {
      const remaining = error.details.remainingAttempts;
      return `PIN incorrecto. ${remaining === 1 ? 'Te queda 1 intento' : `Te quedan ${remaining} intentos`} antes de bloquear la terminal.`;
    }
    if (error.code === 'AUTH_LOCKED' && typeof error.details?.retryAfterSeconds === 'number') {
      const minutes = Math.max(1, Math.ceil(error.details.retryAfterSeconds / 60));
      return `Demasiados intentos fallidos. Intenta de nuevo en ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}.`;
    }
    return MESSAGES[error.code] ?? 'No se pudo completar la operación.';
  }
  return 'Ocurrió un error inesperado en la operación local. Intenta de nuevo.';
}

function translateZodMessage(message: string): string {
  const dictionary: Record<string, string> = {
    'Full passenger name is required for traveler insurance': 'nombre del pasajero requerido (mínimo 5 caracteres)',
    'Invalid phone number': 'teléfono inválido',
    'cashReceivedCents is required for cash payments': 'efectivo recibido requerido',
    'Origin and destination must differ': 'origen y destino deben ser distintos',
    'Seat numbers must be unique within a sale': 'asientos duplicados',
    'Too small: expected string to have >=5 characters': 'nombre demasiado corto',
    'PIN must be 4 to 8 digits': 'el PIN debe tener de 4 a 8 dígitos',
    'Expected terminal id like CAJA-01': 'identificador de terminal inválido',
  };
  return dictionary[message] ?? message;
}
