import { Code, ConnectError } from "@connectrpc/connect";
import {
  AmbiguousWriteError,
  ConflictError,
  DatabaseTooLargeError,
  DatabaseClosedError,
  RateLimitError,
  TransientStoreError,
} from "@puddledb/puddle";
import {
  AbortedError,
  AlreadyExistsError,
  FailedPreconditionError,
  InvalidArgumentError,
  NotFoundError,
  PermissionDeniedError,
  UnauthenticatedError,
} from "../errors.js";

const codes = [
  [AbortedError, Code.Aborted],
  [ConflictError, Code.Aborted],
  [AmbiguousWriteError, Code.Unavailable],
  [DatabaseTooLargeError, Code.ResourceExhausted],
  [RateLimitError, Code.ResourceExhausted],
  [TransientStoreError, Code.Unavailable],
  [DatabaseClosedError, Code.Unavailable],
  [AlreadyExistsError, Code.AlreadyExists],
  [FailedPreconditionError, Code.FailedPrecondition],
  [InvalidArgumentError, Code.InvalidArgument],
  [NotFoundError, Code.NotFound],
  [PermissionDeniedError, Code.PermissionDenied],
  [UnauthenticatedError, Code.Unauthenticated],
] as const;

export function mapError(error: unknown): ConnectError {
  for (const [ErrorType, code] of codes) {
    if (error instanceof ErrorType) return new ConnectError(error.message, code);
  }
  return ConnectError.from(error);
}
