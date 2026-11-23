import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Error with a machine-readable `code` (PRD 2026-11-23 §7) so web and
 * mobile pick their own text: `{ statusCode, code, message, data? }`.
 */
export const codedError = (
  status: HttpStatus,
  code: string,
  message: string,
  data?: Record<string, unknown>,
) =>
  new HttpException(
    { statusCode: status, code, message, ...(data && { data }) },
    status,
  );
