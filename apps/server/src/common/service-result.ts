/**
 * Bridge the framework-independent `ServiceResult`/`ServiceError` union to Nest's
 * HTTP exceptions, preserving the established `{ error, violations?, errors? }`
 * response body shape used by the API contract.
 */
import { HttpException } from "@nestjs/common";
import type { ServiceError, ServiceResult } from "@flowwright/control-plane";

function statusFor(e: ServiceError): number {
  return e.kind === "not_found" ? 404 : e.kind === "unauthorized" ? 401 : e.kind === "conflict" ? 409 : e.kind === "forbidden" ? 403 : 400;
}

export function serviceErrorToHttp(e: ServiceError): HttpException {
  const localization = { ...(e.code !== undefined ? { code: e.code } : {}), ...(e.params !== undefined ? { params: e.params } : {}) };
  const body =
    e.kind === "forbidden" && e.violations
      ? { error: e.message, violations: e.violations, ...localization }
      : e.kind === "invalid" && e.details !== undefined
        ? { error: e.message, errors: e.details, ...localization }
        : { error: e.message, ...localization };
  return new HttpException(body, statusFor(e));
}

/** Return the value or throw the mapped HttpException. */
export function unwrap<T>(result: ServiceResult<T>): T {
  if (result.ok) return result.value;
  throw serviceErrorToHttp(result.error);
}
