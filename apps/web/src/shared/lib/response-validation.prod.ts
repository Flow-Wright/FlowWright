/** Production trusts the same-version server contract and carries no schema runtime. */
export function parseApiResponse<T>(_schemaName: string, value: T): T {
  return value;
}
