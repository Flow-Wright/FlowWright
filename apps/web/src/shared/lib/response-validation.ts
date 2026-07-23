import * as contract from "@flowwright/api-contract";

interface ResponseSchema { parse(value: unknown): unknown }

/** Development/test response validation. Production aliases this module to a no-op. */
export function parseApiResponse<T>(schemaName: string, value: T): T {
  const schema = (contract as Record<string, unknown>)[schemaName] as ResponseSchema | undefined;
  if (schema === undefined || typeof schema.parse !== "function") throw new Error(`Unknown API response schema: ${schemaName}`);
  schema.parse(value);
  return value;
}
