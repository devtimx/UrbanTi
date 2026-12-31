import type { Clock } from '@urbanti/shared-domain';

export const systemClock: Clock = {
  now: () => new Date(),
};

export function createFixedClock(iso: string | Date): Clock & { setNow(value: string | Date): void } {
  let current = typeof iso === 'string' ? new Date(iso) : new Date(iso.getTime());
  return {
    now: () => new Date(current.getTime()),
    setNow(value: string | Date) {
      current = typeof value === 'string' ? new Date(value) : new Date(value.getTime());
    },
  };
}
