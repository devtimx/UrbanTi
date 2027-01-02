import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Delete, KeyRound, LogIn, ShieldCheck } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { useServices } from '@/app/services-context';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Label } from '@/components/ui/input';
import { listOperators } from '@/db/queries';
import { describeError } from '@/lib/error-messages';
import { useSessionStore } from '@/store/session-store';

const KEYPAD_DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

function roleLabel(role: 'OWNER' | 'DISPATCHER' | 'DRIVER' | 'PASSENGER'): string {
  if (role === 'OWNER') return 'Propietario';
  if (role === 'DISPATCHER') return 'Taquilla';
  return role;
}

/** Mandatory PIN login gate; grants the 12-hour offline authorization lease. */
export function PinLogin() {
  const services = useServices();
  const queryClient = useQueryClient();
  const login = useSessionStore((state) => state.login);
  const terminalId = useSessionStore((state) => state.terminalId);

  const [selectedUserId, setSelectedUserId] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);

  const operatorsQuery = useQuery({
    queryKey: ['operators', services.tenantId],
    queryFn: () => listOperators(services.db, services.tenantId),
    staleTime: 60_000,
  });
  const operators = operatorsQuery.data ?? [];

  useEffect(() => {
    if (!selectedUserId && operators.length > 0) setSelectedUserId(operators[0]!.id);
  }, [operators, selectedUserId]);

  const loginMutation = useMutation({
    mutationFn: (input: { userId: string; pin: string }) =>
      services.authenticateWithPin.execute({
        tenantId: services.tenantId,
        userId: input.userId,
        pin: input.pin,
        terminalId,
      }),
    onSuccess: (result, variables) => {
      setPin('');
      setError(null);
      queryClient.clear();
      login(result);
      // Cloud auth is best-effort so the booth never waits on internet to sell.
      void services.connectCloudSession({ userId: result.user.id, pin: variables.pin });
    },
    onError: (cause) => {
      setPin('');
      setError(describeError(cause));
    },
  });

  const pinValid = /^\d{4,8}$/.test(pin);
  const canSubmit = selectedUserId.length > 0 && pinValid && !loginMutation.isPending;

  const submit = () => {
    if (!canSubmit) return;
    setError(null);
    loginMutation.mutate({ userId: selectedUserId, pin });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit();
  };

  const appendDigit = (digit: string) => {
    setError(null);
    setPin((current) => (current.length >= 8 ? current : `${current}${digit}`));
  };

  const removeDigit = () => {
    setError(null);
    setPin((current) => current.slice(0, -1));
  };

  return (
    <div className="grid min-h-screen place-items-center bg-background px-4 py-8">
      <div className="w-full max-w-md space-y-4">
        <div className="flex items-center justify-center gap-2.5">
          <div className="grid h-10 w-10 place-items-center rounded-xl bg-primary text-sm font-bold text-primary-foreground">
            UT
          </div>
          <div className="leading-tight">
            <div className="text-base font-bold tracking-tight">UrbanTi</div>
            <div className="text-[11px] font-medium uppercase tracking-widest text-muted-foreground">
              Control de taquilla
            </div>
          </div>
        </div>

        <Card>
          <CardHeader className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-primary-soft text-primary">
                  <KeyRound className="h-4 w-4" />
                </span>
                <CardTitle>Iniciar sesión</CardTitle>
              </div>
              <Badge variant="neutral">Terminal {terminalId}</Badge>
            </div>
            <CardDescription>
              Selecciona tu operador e ingresa tu PIN. La sesión funciona sin internet y se renueva con un lease local de 12
              horas.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label>Operador</Label>
              {operatorsQuery.isLoading ? (
                <div className="h-11 animate-pulse rounded-lg bg-muted" />
              ) : operators.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-3 text-sm text-muted-foreground">
                  No hay operadores activos configurados en esta terminal.
                </p>
              ) : (
                <div role="radiogroup" aria-label="Operador" className="grid gap-2">
                  {operators.map((operator) => {
                    const selected = operator.id === selectedUserId;
                    return (
                      <button
                        key={operator.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => {
                          setSelectedUserId(operator.id);
                          setPin('');
                          setError(null);
                        }}
                        className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                          selected
                            ? 'border-primary bg-primary-soft/60 ring-1 ring-primary'
                            : 'border-border bg-card hover:border-primary/40 hover:bg-muted/50'
                        }`}
                      >
                        <span>
                          <span className="block text-sm font-semibold">{operator.fullName}</span>
                          <span className="block text-xs text-muted-foreground">{roleLabel(operator.role)}</span>
                        </span>
                        <Badge variant={selected ? 'default' : 'neutral'}>{roleLabel(operator.role)}</Badge>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <form className="space-y-3" onSubmit={handleSubmit}>
              <div className="space-y-1.5">
                <Label htmlFor="operator-pin">PIN de operador</Label>
                <Input
                  id="operator-pin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  autoFocus
                  maxLength={8}
                  value={pin}
                  onChange={(event) => {
                    setError(null);
                    setPin(event.target.value.replace(/\D/g, '').slice(0, 8));
                  }}
                  placeholder="4 a 8 dígitos"
                  className="h-12 text-center text-xl font-semibold tracking-[0.4em]"
                  aria-invalid={Boolean(error)}
                  aria-describedby={error ? 'login-error' : undefined}
                />
              </div>

              <div className="grid grid-cols-3 gap-2" aria-label="Teclado numérico">
                {KEYPAD_DIGITS.map((digit) => (
                  <button
                    key={digit}
                    type="button"
                    onClick={() => appendDigit(digit)}
                    disabled={loginMutation.isPending}
                    className="h-12 rounded-lg border border-border bg-card text-lg font-semibold transition-colors hover:border-primary/40 hover:bg-muted/50 disabled:opacity-50"
                  >
                    {digit}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setPin('');
                  }}
                  disabled={loginMutation.isPending}
                  className="h-12 rounded-lg border border-border bg-muted/40 text-xs font-semibold uppercase tracking-wide text-muted-foreground transition-colors hover:bg-muted disabled:opacity-50"
                >
                  Limpiar
                </button>
                <button
                  type="button"
                  onClick={() => appendDigit('0')}
                  disabled={loginMutation.isPending}
                  className="h-12 rounded-lg border border-border bg-card text-lg font-semibold transition-colors hover:border-primary/40 hover:bg-muted/50 disabled:opacity-50"
                >
                  0
                </button>
                <button
                  type="button"
                  onClick={removeDigit}
                  disabled={loginMutation.isPending}
                  aria-label="Borrar dígito"
                  className="grid h-12 place-items-center rounded-lg border border-border bg-muted/40 text-muted-foreground transition-colors hover:bg-muted disabled:opacity-50"
                >
                  <Delete className="h-4 w-4" />
                </button>
              </div>

              {error ? (
                <div
                  id="login-error"
                  role="alert"
                  className="rounded-lg border border-red-200 bg-destructive-soft px-3 py-2 text-sm font-medium text-red-800"
                >
                  {error}
                </div>
              ) : null}

              <Button type="submit" className="h-11 w-full" disabled={!canSubmit}>
                <LogIn className="h-4 w-4" />
                {loginMutation.isPending ? 'Validando PIN…' : 'Entrar a caja'}
              </Button>
            </form>

            <p className="flex items-start gap-2 text-[11px] leading-relaxed text-muted-foreground">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              El PIN se valida localmente con PBKDF2-SHA256 y se bloquea la terminal tras 5 intentos fallidos.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
