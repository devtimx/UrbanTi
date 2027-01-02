import { isDomainError } from '@urbanti/shared-domain';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Download, History, RefreshCw, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useServices } from '@/app/services-context';
import {
  BackupError,
  parseBackupArchive,
  type BackupMetadata,
} from '@/backup/backup-format';
import { describeBackupFailure } from '@/backup/auto-backup';
import type { OpenedArchive } from '@/backup/platform-backup';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Label } from '@/components/ui/input';
import { describeError } from '@/lib/error-messages';
import { useSessionStore } from '@/store/session-store';

interface FeedbackMessage {
  kind: 'success' | 'warning' | 'error';
  text: string;
}

interface PendingRestore {
  fileName: string;
  archiveBytes: Uint8Array;
  metadata: BackupMetadata;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('es-MX', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function describeRestoreFailure(error: unknown): string {
  if (isDomainError(error)) return describeError(error);
  return describeBackupFailure(error);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BackupPage() {
  const services = useServices();
  const queryClient = useQueryClient();
  const { session, terminalId } = useSessionStore();
  const isOwner = session?.role === 'OWNER';
  const tenantId = session?.tenantId ?? services.tenantId;

  const [busy, setBusy] = useState<'backup' | 'open' | 'restore' | null>(null);
  const [message, setMessage] = useState<FeedbackMessage | null>(null);
  const [pendingRestore, setPendingRestore] = useState<PendingRestore | null>(null);
  const [pickedArchive, setPickedArchive] = useState<OpenedArchive | null>(null);
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [ownerPin, setOwnerPin] = useState('');
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const restorePointsQuery = useQuery({
    queryKey: ['restorePoints', tenantId],
    queryFn: () => services.backup.listRestorePoints(),
    staleTime: 10_000,
  });
  const restorePoints = restorePointsQuery.data ?? [];

  const handleCreateBackup = async () => {
    if (!session || busy) return;
    setBusy('backup');
    setMessage(null);
    try {
      const passphrase = backupPassphrase.trim();
      const created = await services.backup.createBackup({
        source: 'MANUAL',
        actorUserId: session.userId,
        passphrase: passphrase.length > 0 ? passphrase : undefined,
      });
      const saved = await services.backupPlatform.saveArchive({
        fileName: created.fileName,
        archive: created.archive,
      });
      if (!saved.saved) {
        setMessage({ kind: 'warning', text: 'Respaldo cancelado; no se escribió ningún archivo.' });
        return;
      }
      setBackupPassphrase('');
      setMessage({
        kind: 'success',
        text: `Respaldo guardado como ${saved.fileName} ${passphrase.length > 0 ? '(cifrado AES-256-GCM) ' : ''}(${formatBytes(created.metadata.databaseBytes)} · SHA-256 ${created.metadata.databaseSha256.slice(0, 16)}…).`,
      });
    } catch (error) {
      setMessage({ kind: 'error', text: describeBackupFailure(error) });
    } finally {
      setBusy(null);
    }
  };

  const validateRestoreArchive = async (archive: OpenedArchive, passphrase: string) => {
    try {
      const parsed = await parseBackupArchive(
        archive.bytes,
        { passphrase: passphrase.length > 0 ? passphrase : undefined },
      );
      if (parsed.metadata.tenantId !== tenantId) {
        setPendingRestore(null);
        setMessage({
          kind: 'error',
          text: 'El respaldo seleccionado pertenece a otra empresa y no puede restaurarse en esta terminal.',
        });
        return;
      }
      setPendingRestore({
        fileName: archive.fileName,
        archiveBytes: archive.bytes,
        metadata: parsed.metadata,
      });
    } catch (error) {
      setPendingRestore(null);
      const code = error instanceof BackupError ? error.code : '';
      if (code === 'PASSPHRASE_REQUIRED') {
        setMessage({
          kind: 'warning',
          text: 'El respaldo está cifrado; ingresa su contraseña y presiona «Validar contraseña».',
        });
        return;
      }
      if (code === 'INVALID_PASSPHRASE') {
        setMessage({
          kind: 'error',
          text: 'La contraseña no coincide o el archivo fue alterado. Verifícala e intenta de nuevo.',
        });
        return;
      }
      setMessage({ kind: 'error', text: describeBackupFailure(error) });
    }
  };

  const handlePickRestore = async () => {
    if (!isOwner || busy) return;
    setBusy('open');
    setMessage(null);
    setPendingRestore(null);
    setPickedArchive(null);
    setRestoreError(null);
    setOwnerPin('');
    try {
      const opened = await services.backupPlatform.openArchive();
      if (!opened) return;
      setPickedArchive(opened);
      await validateRestoreArchive(opened, restorePassphrase.trim());
    } catch (error) {
      setMessage({ kind: 'error', text: describeBackupFailure(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleValidatePickedArchive = async () => {
    if (!pickedArchive || busy) return;
    setBusy('open');
    setMessage(null);
    try {
      await validateRestoreArchive(pickedArchive, restorePassphrase.trim());
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async () => {
    if (!pendingRestore || !session || busy) return;
    if (!/^\d{4,8}$/.test(ownerPin)) {
      setRestoreError('Ingresa el PIN de Propietario (4 a 8 dígitos) para autorizar la restauración.');
      return;
    }
    setBusy('restore');
    setRestoreError(null);
    try {
      const passphrase = restorePassphrase.trim();
      const result = await services.backup.restoreBackup({
        archiveBytes: pendingRestore.archiveBytes,
        ownerUserId: session.userId,
        ownerPin,
        fileName: pendingRestore.fileName,
        terminalId: services.terminalId,
        passphrase: passphrase.length > 0 ? passphrase : undefined,
      });
      setPendingRestore(null);
      setPickedArchive(null);
      setRestorePassphrase('');
      setOwnerPin('');
      setMessage({
        kind: 'success',
        text: `Base local restaurada y validada. Se guardó un punto de restauración previo (${result.restorePointId.slice(0, 8)}…).`,
      });
      queryClient.clear();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['restorePoints'] }),
        queryClient.invalidateQueries({ queryKey: ['tripBoard'] }),
        queryClient.invalidateQueries({ queryKey: ['openShift'] }),
        queryClient.invalidateQueries({ queryKey: ['shifts'] }),
      ]);
    } catch (error) {
      setRestoreError(describeRestoreFailure(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Respaldos locales</h1>
          <p className="text-sm text-muted-foreground">
            Respaldo soberano de la base local con verificación SHA-256, restauración segura y punto de rollback. No requiere
            internet.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="neutral">Terminal {terminalId}</Badge>
          <Badge variant={isOwner ? 'success' : 'neutral'}>{isOwner ? 'Propietario' : 'Solo lectura'}</Badge>
        </div>
      </div>

      {message ? (
        <div
          role="status"
          className={
            message.kind === 'success'
              ? 'flex items-start gap-2 rounded-xl border border-green-200 bg-success-soft px-4 py-3 text-sm text-green-900'
              : message.kind === 'warning'
                ? 'flex items-start gap-2 rounded-xl border border-amber-200 bg-warning-soft px-4 py-3 text-sm text-amber-900'
                : 'flex items-start gap-2 rounded-xl border border-red-200 bg-destructive-soft px-4 py-3 text-sm text-red-800'
          }
        >
          {message.kind === 'success' ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{message.text}</span>
        </div>
      ) : null}

      <div className="grid items-start gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Download className="h-4 w-4 text-muted-foreground" />
              <CardTitle>Crear respaldo</CardTitle>
            </div>
            <CardDescription>
              Copia en caliente de `urbanti.sqlite` (VACUUM INTO) empaquetada con metadatos de sucursal, fecha y suma
              SHA-256. Elige carpeta local, memoria USB o disco externo.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="backup-passphrase">Contraseña de cifrado (opcional)</Label>
              <Input
                id="backup-passphrase"
                type="password"
                autoComplete="new-password"
                value={backupPassphrase}
                onChange={(event) => setBackupPassphrase(event.target.value)}
                placeholder="Mínimo 8 caracteres; vacío = sin cifrar"
              />
              <p className="text-xs text-muted-foreground">
                Con contraseña, la base se cifra con AES-256-GCM (PBKDF2-SHA256); sin ella se conserva el formato
                verificable por SHA-256.
              </p>
            </div>
            <Button
              className="w-full"
              onClick={() => void handleCreateBackup()}
              disabled={
                busy !== null ||
                !session ||
                (backupPassphrase.trim().length > 0 && backupPassphrase.trim().length < 8)
              }
            >
              <Download className="h-4 w-4" />
              {busy === 'backup' ? 'Generando respaldo…' : 'Crear y guardar respaldo (.urbanti-backup)'}
            </Button>
            <p className="text-xs text-muted-foreground">
              Los cierres de turno (Corte Z) intentan generar automáticamente un respaldo con prefijo
              `urbanti-corte-z-…`; si cancelas el diálogo, el corte queda marcado sin respaldo exportado.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-muted-foreground" />
              <CardTitle>Restaurar respaldo</CardTitle>
            </div>
            <CardDescription>
              Solo el Propietario (PIN) puede restaurar. Antes de reemplazar la base se valida integridad, esquema y
              empresa, y se guarda un punto de restauración previo.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {!isOwner ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-3 text-sm text-muted-foreground">
                Inicia sesión como Propietario para restaurar un respaldo.
              </p>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="restore-passphrase">Contraseña del respaldo (si está cifrado)</Label>
                  <Input
                    id="restore-passphrase"
                    type="password"
                    autoComplete="off"
                    value={restorePassphrase}
                    onChange={(event) => {
                      setRestorePassphrase(event.target.value);
                      setRestoreError(null);
                    }}
                    placeholder="Vacío para respaldos sin cifrar"
                  />
                </div>
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() => void handlePickRestore()}
                  disabled={busy !== null}
                >
                  <RefreshCw className="h-4 w-4" />
                  {busy === 'open' ? 'Abriendo archivo…' : 'Seleccionar archivo .urbanti-backup'}
                </Button>
                {pickedArchive && !pendingRestore ? (
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => void handleValidatePickedArchive()}
                    disabled={busy !== null}
                  >
                    <ShieldCheck className="h-4 w-4" />
                    Validar contraseña
                  </Button>
                ) : null}

                {pendingRestore ? (
                  <div className="space-y-3 rounded-xl border border-amber-200 bg-warning-soft/50 p-4">
                    <div className="text-sm font-semibold">Confirmar restauración</div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <dt>Archivo</dt>
                      <dd className="font-medium text-foreground">{pendingRestore.fileName}</dd>
                      <dt>Generado</dt>
                      <dd className="font-medium text-foreground">
                        {formatDateTime(pendingRestore.metadata.createdAt)} · {pendingRestore.metadata.source}
                      </dd>
                      <dt>Tamaño BD</dt>
                      <dd className="font-medium text-foreground">{formatBytes(pendingRestore.metadata.databaseBytes)}</dd>
                      <dt>SHA-256</dt>
                      <dd className="break-all font-mono text-[11px] text-foreground">
                        {pendingRestore.metadata.databaseSha256}
                      </dd>
                    </dl>
                    <div className="space-y-1.5">
                      <Label htmlFor="restore-owner-pin">PIN de Propietario</Label>
                      <Input
                        id="restore-owner-pin"
                        type="password"
                        inputMode="numeric"
                        autoComplete="off"
                        maxLength={8}
                        value={ownerPin}
                        onChange={(event) => {
                          setOwnerPin(event.target.value.replace(/\D/g, '').slice(0, 8));
                          setRestoreError(null);
                        }}
                        placeholder="4 a 8 dígitos"
                        aria-invalid={Boolean(restoreError)}
                      />
                    </div>
                    {restoreError ? (
                      <div role="alert" className="rounded-lg border border-red-200 bg-destructive-soft px-3 py-2 text-sm text-red-800">
                        {restoreError}
                      </div>
                    ) : null}
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <Button
                        variant="destructive"
                        className="flex-1"
                        onClick={() => void handleRestore()}
                        disabled={busy !== null || ownerPin.length < 4}
                      >
                        {busy === 'restore' ? 'Validando y restaurando…' : 'Restaurar base local'}
                      </Button>
                      <Button
                        variant="ghost"
                        onClick={() => {
                          setPendingRestore(null);
                          setPickedArchive(null);
                          setRestorePassphrase('');
                          setOwnerPin('');
                          setRestoreError(null);
                        }}
                        disabled={busy === 'restore'}
                      >
                        Cancelar
                      </Button>
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-muted-foreground" />
            <CardTitle>Puntos de restauración previos</CardTitle>
          </div>
          <CardDescription>
            Copias automáticas tomadas justo antes de cada restauración en esta terminal (almacenamiento local del
            navegador o memoria de la sesión).
          </CardDescription>
        </CardHeader>
        <CardContent>
          {restorePointsQuery.isLoading ? (
            <div className="h-16 animate-pulse rounded-lg bg-muted" />
          ) : restorePoints.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-sm text-muted-foreground">
              Aún no hay puntos de restauración.
            </p>
          ) : (
            <div className="divide-y divide-border rounded-lg border border-border">
              {restorePoints.map((point) => (
                <div key={point.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
                  <div>
                    <div className="font-semibold">{formatDateTime(point.createdAt)}</div>
                    <div className="text-xs text-muted-foreground">{point.fileName}</div>
                  </div>
                  <div className="text-right text-xs text-muted-foreground">
                    <div>{formatBytes(point.metadata.databaseBytes)}</div>
                    <div className="font-mono">{point.metadata.databaseSha256.slice(0, 16)}…</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
