import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Lock, Unlock } from 'lucide-react';
import { useState } from 'react';
import { DEFAULT_TENANT_ID } from '@/app/container';
import { useServices } from '@/app/services-context';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Label } from '@/components/ui/input';
import { parseMxnToCents, parseMxnToCentsStrict } from '@/infra/money-input';
import { describeError } from '@/lib/error-messages';
import { formatCentsMxn } from '@urbanti/shared-domain';
import { useSessionStore } from '@/store/session-store';

interface OpenShiftPanelProps {
  compact?: boolean;
  onOpened?: (shiftId: string) => void;
}

/** Mandatory cash shift opening gate for the terminal. */
export function OpenShiftPanel({ compact = false, onOpened }: OpenShiftPanelProps) {
  const services = useServices();
  const queryClient = useQueryClient();
  const { session, terminalId } = useSessionStore();
  const tenantId = session?.tenantId ?? DEFAULT_TENANT_ID;
  const operatorUserId = session?.userId ?? '';
  const [openingInput, setOpeningInput] = useState('500.00');
  const [error, setError] = useState<string | null>(null);
  const openingCents = parseMxnToCents(openingInput);

  const mutation = useMutation({
    mutationFn: async () => {
      const openingCashCents = parseMxnToCentsStrict(openingInput, 'Fondo de caja');
      return services.openCashShift.execute({
        tenantId,
        terminalId,
        userId: operatorUserId,
        openingCashCents,
      });
    },
    onSuccess: async (shift) => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ['openShift'] });
      await queryClient.invalidateQueries({ queryKey: ['shifts'] });
      onOpened?.(shift.id);
    },
    onError: (cause) => setError(describeError(cause)),
  });

  return (
    <Card className={compact ? 'border-primary/30' : 'border-primary/30'}>
      <CardHeader className={compact ? 'px-4 py-3' : undefined}>
        <div className="flex items-center gap-2">
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-primary-soft text-primary">
            <Lock className="h-4 w-4" />
          </span>
          <div>
            <CardTitle>Abrir turno de caja</CardTitle>
            {!compact ? (
              <CardDescription>Necesitas un turno abierto en esta terminal para poder cobrar.</CardDescription>
            ) : null}
          </div>
        </div>
      </CardHeader>
      <CardContent className={compact ? 'space-y-3 px-4 py-3' : 'space-y-3'}>
        <div className="space-y-1.5">
          <Label htmlFor="opening-cash">Fondo inicial en caja (MXN)</Label>
          <div className="flex gap-2">
            <Input
              id="opening-cash"
              inputMode="decimal"
              value={openingInput}
              onChange={(event) => setOpeningInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') mutation.mutate();
              }}
              aria-invalid={openingInput.length > 0 && openingCents === null}
            />
            <Button onClick={() => mutation.mutate()} disabled={mutation.isPending || openingCents === null}>
              <Unlock className="h-4 w-4" />
              {mutation.isPending ? 'Abriendo…' : 'Abrir turno'}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {openingCents !== null
              ? `Se registrará un fondo de ${formatCentsMxn(openingCents)} para terminal ${terminalId}.`
              : 'Captura un monto válido con hasta 2 decimales.'}
          </p>
        </div>
        {error ? (
          <div role="alert" className="rounded-lg border border-red-200 bg-destructive-soft px-3 py-2 text-sm text-red-800">
            {error}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
