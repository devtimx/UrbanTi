import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler, RequestHandler, Response } from 'express';
import { DomainError, httpStatusForErrorCode, isDomainError } from '@urbanti/shared-domain';
import { ZodError } from 'zod';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
export const PROBLEM_TYPE_BASE = 'https://urbanti.mx/problems';

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  code?: string;
  requestId?: string;
  errors?: { path: string; message: string }[];
}

export interface Logger {
  error(message: string, meta?: Record<string, unknown>): void;
}

const STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function problemType(code: string): string {
  return `${PROBLEM_TYPE_BASE}/${code.toLowerCase().replaceAll('_', '-')}`;
}

export function buildProblem(input: {
  status: number;
  code: string;
  detail: string;
  instance?: string;
  requestId?: string;
  errors?: { path: string; message: string }[];
}): ProblemDetails {
  const problem: ProblemDetails = {
    type: problemType(input.code),
    title: STATUS_TITLES[input.status] ?? 'Error',
    status: input.status,
    detail: input.detail,
    code: input.code,
  };
  if (input.instance) problem.instance = input.instance;
  if (input.requestId) problem.requestId = input.requestId;
  if (input.errors && input.errors.length > 0) problem.errors = input.errors;
  return problem;
}

export function sendProblem(res: Response, problem: ProblemDetails): void {
  res.status(problem.status).type(PROBLEM_CONTENT_TYPE).json(problem);
}

export function problemForDomainError(
  error: DomainError,
  context: { instance?: string; requestId?: string } = {},
): ProblemDetails {
  return buildProblem({
    status: httpStatusForErrorCode(error.code),
    code: error.code,
    detail: error.message,
    instance: context.instance,
    requestId: context.requestId,
  });
}

/**
 * Adds a request correlation id, conservative security headers and a
 * sanitized RFC 9457 Problem Details 404 for unknown routes.
 */
export const requestContext: RequestHandler = (req, res, next) => {
  const incoming = req.header('x-request-id');
  const requestId = incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'no-store');
  next();
};

export const notFoundHandler: RequestHandler = (req, res) => {
  sendProblem(
    res,
    buildProblem({
      status: 404,
      code: 'NOT_FOUND',
      detail: 'El recurso solicitado no existe',
      instance: req.path,
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
    }),
  );
};

interface BodyParserError {
  type?: unknown;
  status?: unknown;
  statusCode?: unknown;
}

function bodyParserErrorType(error: unknown): { type?: string; status?: number } {
  if (typeof error !== 'object' || error === null) return {};
  const candidate = error as BodyParserError;
  return {
    type: typeof candidate.type === 'string' ? candidate.type : undefined,
    status:
      typeof candidate.status === 'number'
        ? candidate.status
        : typeof candidate.statusCode === 'number'
          ? candidate.statusCode
          : undefined,
  };
}

/**
 * Central error boundary: translates domain, validation and body-parser errors
 * into RFC 9457 Problem Details and guarantees unexpected errors never leak
 * stack traces, SQL or filesystem paths to the client.
 */
export function createErrorHandler(logger: Logger = console): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const instance = req.path;
    const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined;

    if (isDomainError(error)) {
      sendProblem(res, problemForDomainError(error, { instance, requestId }));
      return;
    }

    if (error instanceof ZodError) {
      sendProblem(
        res,
        buildProblem({
          status: 400,
          code: 'VALIDATION_ERROR',
          detail: 'La solicitud contiene datos invalidos',
          instance,
          requestId,
          errors: error.issues.map((issue) => ({
            path: issue.path.map(String).join('.'),
            message: issue.message,
          })),
        }),
      );
      return;
    }

    const parserError = bodyParserErrorType(error);
    if (parserError.type === 'entity.too.large' || parserError.status === 413) {
      sendProblem(
        res,
        buildProblem({
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          detail: 'El cuerpo de la solicitud excede el limite permitido',
          instance,
          requestId,
        }),
      );
      return;
    }

    if (
      parserError.type === 'entity.parse.failed' ||
      (error instanceof SyntaxError && parserError.status === 400)
    ) {
      sendProblem(
        res,
        buildProblem({
          status: 400,
          code: 'INVALID_JSON',
          detail: 'El cuerpo de la solicitud no es un JSON valido',
          instance,
          requestId,
        }),
      );
      return;
    }

    if (error instanceof URIError) {
      sendProblem(
        res,
        buildProblem({
          status: 400,
          code: 'VALIDATION_ERROR',
          detail: 'La solicitud contiene datos invalidos',
          instance,
          requestId,
        }),
      );
      return;
    }

    logger.error('[urbanti-api] error interno no controlado', {
      requestId,
      method: req.method,
      name: error instanceof Error ? error.name : 'UnknownError',
    });

    sendProblem(
      res,
      buildProblem({
        status: 500,
        code: 'INTERNAL_ERROR',
        detail: 'Ocurrio un error interno. Intenta de nuevo mas tarde.',
        instance,
        requestId,
      }),
    );
  };
}
