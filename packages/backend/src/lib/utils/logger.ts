import winston from 'winston';

import { getRequestContext } from './request-context';
import { redactSecretsInString } from './secret-patterns';

/**
 * Sensitive field patterns to redact from logs
 */
const SENSITIVE_PATTERNS = [
  /password/i,
  /secret/i,
  /token/i,
  /api[_-]?key/i,
  /apikey/i,
  /bearer/i,
  /credential/i,
  /private[_-]?key/i,
  /access[_-]?key/i,
  /session[_-]?id/i,
  /cookie/i,
  /jwt/i,
  /authorization/i,
  /credit[_-]?card/i,
  /card[_-]?number/i,
  /cvv/i,
  /ssn/i,
  /social[_-]?security/i,
  /encryption[_-]?key/i,
  /signing[_-]?key/i,
  /webhook[_-]?secret/i,
  /client[_-]?secret/i,
  /refresh[_-]?token/i,
];

const REDACTED = '[REDACTED]';

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * Recursively redact sensitive data from an object
 */
function redactSensitiveData(obj: unknown, depth = 0): unknown {
  if (depth > 10) return '[MAX_DEPTH_EXCEEDED]';
  if (obj === null || obj === undefined) return obj;

  if (typeof obj === 'string') {
    return redactSecretsInString(obj).text;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => redactSensitiveData(item, depth + 1));
  }

  if (typeof obj === 'object') {
    const redacted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (isSensitiveKey(key)) {
        redacted[key] = REDACTED;
      } else {
        redacted[key] = redactSensitiveData(value, depth + 1);
      }
    }
    return redacted;
  }

  return obj;
}

/**
 * Logger-level redaction format. Runs before every transport's format
 * so any future transport (file, http, network) inherits the same
 * credential sweep without per-transport opt-in.
 *
 * Mutates `info` in place: scrubs `info.message` strings via the
 * comprehensive secret-pattern catalog, and walks every own enumerable
 * meta key to redact by both key-name and value-pattern. Winston's
 * Symbol-keyed internals (level/message/splat) are left untouched.
 */
const redactFormat = winston.format((info) => {
  if (typeof info.message === 'string') {
    info.message = redactSecretsInString(info.message).text;
  }
  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'message' || key === 'timestamp') continue;
    if (isSensitiveKey(key)) {
      (info as Record<string, unknown>)[key] = REDACTED;
    } else {
      (info as Record<string, unknown>)[key] = redactSensitiveData(
        (info as Record<string, unknown>)[key]
      );
    }
  }
  return info;
});

/**
 * Stamps the in-flight request's `ip` and `requestId` onto every log line, so
 * an existing `logger.info('...', { meta })` call gains them with no call-site
 * change. Outside a request (startup, crons, workers) the store is empty and
 * the record is left untouched.
 *
 * An explicit meta key always wins - a call site that already passes its own
 * `ip` (e.g. security.ts logging a header-derived address) is not overwritten.
 *
 * Runs BEFORE `redactFormat` in the combine below so these fields go through
 * the same credential sweep as everything else.
 */
const requestContextFormat = winston.format((info) => {
  const context = getRequestContext();
  if (!context) return info;

  const record = info as Record<string, unknown>;
  if (context.ip !== undefined && record.ip === undefined) {
    record.ip = context.ip;
  }
  if (context.requestId !== undefined && record.requestId === undefined) {
    record.requestId = context.requestId;
  }
  return info;
});

// Simple console format for development
const simpleDevFormat = winston.format.combine(
  winston.format.timestamp({ format: 'HH:mm:ss' }),
  winston.format.colorize(),
  winston.format.printf(({ level, message, timestamp, ...meta }) => {
    const metaKeys = Object.keys(meta).filter(
      (k) => k !== 'splat' && k !== 'Symbol(splat)'
    );
    if (metaKeys.length === 0) return `${timestamp} ${level}: ${message}`;
    const safeMeta = { ...meta };
    delete (safeMeta as Record<string, unknown>)['splat'];
    return `${timestamp} ${level}: ${message} ${JSON.stringify(safeMeta, null, 0)}`;
  })
);

const productionFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.json()
);

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  exitOnError: false,
  // Default (logger-level) format runs before every transport's format, so
  // request-context stamping and redaction always land first regardless of
  // where bytes go next. Order matters: context is added, then redacted.
  format: winston.format.combine(requestContextFormat(), redactFormat()),
  transports: [
    new winston.transports.Console({
      format:
        process.env.NODE_ENV === 'production'
          ? productionFormat
          : simpleDevFormat,
    }),
  ],
});

// Add file transports in development
if (process.env.NODE_ENV !== 'production') {
  logger.add(
    new winston.transports.File({
      filename: 'logs/error.log',
      level: 'error',
      format: productionFormat,
    })
  );
  logger.add(
    new winston.transports.File({
      filename: 'logs/combined.log',
      format: productionFormat,
    })
  );
}

export default logger;
