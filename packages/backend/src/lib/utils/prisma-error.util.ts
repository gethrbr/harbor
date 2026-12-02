import { Prisma } from '@prisma/client';

// Define error codes enum for better readability
export enum PrismaErrorCode {
  UNIQUE_CONSTRAINT_VIOLATION = 'P2002',
  RECORD_NOT_FOUND = 'P2025',
  VALUE_TOO_LONG = 'P2000',
  SEARCH_FAILED = 'P2001',
  FOREIGN_KEY_VIOLATION = 'P2003',
  INVALID_TYPE = 'P2005',
  INVALID_VALUE = 'P2006',
  NULL_VIOLATION = 'P2011',
  MISSING_REQUIRED_FIELD = 'P2012',
  RELATION_VIOLATION = 'P2014',
  RELATED_RECORD_NOT_FOUND = 'P2015',
}

/** A unique-key violation (P2002), duck-typed so any Prisma client's error matches. */
export function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code ===
      PrismaErrorCode.UNIQUE_CONSTRAINT_VIOLATION
  );
}

// Define custom error types
enum CustomErrorType {
  DUPLICATE_ENTRY = 'DUPLICATE_ENTRY',
  NOT_FOUND = 'NOT_FOUND',
  INVALID_INPUT = 'INVALID_INPUT',
  FOREIGN_KEY_ERROR = 'FOREIGN_KEY_ERROR',
  VALIDATION_ERROR = 'VALIDATION_ERROR',
  DATABASE_ERROR = 'DATABASE_ERROR',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
}

interface ErrorResponse {
  message: string;
  type: CustomErrorType;
  status: number;
}

export function handlePrismaError(
  error: unknown,
  entity: string = 'record',
  customMessages?: Record<PrismaErrorCode | string, string>
): ErrorResponse {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const defaultMessages: Record<PrismaErrorCode, ErrorResponse> = {
      [PrismaErrorCode.UNIQUE_CONSTRAINT_VIOLATION]: {
        message: `A ${entity} with this identifier already exists`,
        type: CustomErrorType.DUPLICATE_ENTRY,
        status: 409,
      },
      [PrismaErrorCode.RECORD_NOT_FOUND]: {
        message: `${entity} not found`,
        type: CustomErrorType.NOT_FOUND,
        status: 404,
      },
      [PrismaErrorCode.VALUE_TOO_LONG]: {
        message: 'Input value exceeds maximum length',
        type: CustomErrorType.INVALID_INPUT,
        status: 400,
      },
      [PrismaErrorCode.SEARCH_FAILED]: {
        message: `Failed to find ${entity}`,
        type: CustomErrorType.NOT_FOUND,
        status: 404,
      },
      [PrismaErrorCode.FOREIGN_KEY_VIOLATION]: {
        message: 'Referenced record does not exist',
        type: CustomErrorType.FOREIGN_KEY_ERROR,
        status: 400,
      },
      [PrismaErrorCode.INVALID_TYPE]: {
        message: 'Invalid data type provided',
        type: CustomErrorType.VALIDATION_ERROR,
        status: 400,
      },
      [PrismaErrorCode.INVALID_VALUE]: {
        message: 'Invalid input value provided',
        type: CustomErrorType.VALIDATION_ERROR,
        status: 400,
      },
      [PrismaErrorCode.NULL_VIOLATION]: {
        message: 'Required field cannot be empty',
        type: CustomErrorType.VALIDATION_ERROR,
        status: 400,
      },
      [PrismaErrorCode.MISSING_REQUIRED_FIELD]: {
        message: 'Required field is missing',
        type: CustomErrorType.VALIDATION_ERROR,
        status: 400,
      },
      [PrismaErrorCode.RELATION_VIOLATION]: {
        message: 'Invalid relationship between records',
        type: CustomErrorType.FOREIGN_KEY_ERROR,
        status: 400,
      },
      [PrismaErrorCode.RELATED_RECORD_NOT_FOUND]: {
        message: 'Related record not found',
        type: CustomErrorType.NOT_FOUND,
        status: 404,
      },
    };

    const defaultError = defaultMessages[error.code as PrismaErrorCode] || {
      message: `Database error: ${error.code}`,
      type: CustomErrorType.DATABASE_ERROR,
      status: 500,
    };

    if (customMessages && customMessages[error.code]) {
      return {
        ...defaultError,
        message: customMessages[error.code],
      };
    }

    return defaultError;
  }

  if (error instanceof Prisma.PrismaClientValidationError) {
    return {
      message: 'Invalid data provided',
      type: CustomErrorType.VALIDATION_ERROR,
      status: 400,
    };
  }

  return {
    message: 'An unexpected error occurred',
    type: CustomErrorType.INTERNAL_ERROR,
    status: 500,
  };
}
