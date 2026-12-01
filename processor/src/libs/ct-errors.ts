export function hasStatusCode(error: unknown, statusCode: number): boolean {
  return error instanceof Object && 'statusCode' in error && error.statusCode === statusCode;
}

export function isCustomObjectError(error: unknown, statusCode: number, code: string): boolean {
  if (!hasStatusCode(error, statusCode)) return false;
  const { body } = error as { body?: { errors?: { code?: string }[] } };
  return body?.errors?.some((entry) => entry.code === code) ?? false;
}

export function isCustomObjectCreateConflict(error: unknown): boolean {
  return isCustomObjectError(error, 409, 'ConcurrentModification') || isCustomObjectError(error, 400, 'DuplicateField');
}
