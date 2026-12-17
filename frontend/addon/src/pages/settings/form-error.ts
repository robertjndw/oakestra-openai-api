/** The message of one entry in React Hook Form's error tree, whose shape depends on the path. */
export const errorMessage = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message
    : undefined;
