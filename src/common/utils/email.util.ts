import { Transform } from 'class-transformer';

/** Trims and lowercases an email before it is validated; a non-string is left for IsEmail to refuse. */
export const NormalizeEmail = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  );
