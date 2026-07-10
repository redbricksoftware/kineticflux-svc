import { ConflictException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { isUniqueViolation, rethrowIfNameCollision } from './templateNameCollision.js';

function makePgError(overrides: { code?: string; constraint?: string; message?: string } = {}): QueryFailedError {
  const driverError = {
    message: overrides.message ?? 'duplicate key value violates unique constraint "some_constraint"',
    code: overrides.code ?? '23505',
    constraint: overrides.constraint ?? 'some_constraint',
    name: 'error',
  } as unknown as Error;
  return new QueryFailedError('INSERT ...', [], driverError);
}

describe('templateNameCollision helpers', () => {
  describe('rethrowIfNameCollision (existing behavior, unchanged)', () => {
    it('translates a name-scope collision into a 409 ConflictException', () => {
      const err = makePgError({ message: 'duplicate key value violates unique constraint "uq_template_name_per_scope"' });
      expect(() => rethrowIfNameCollision(err)).toThrow(ConflictException);
    });

    it('rethrows any other error unchanged', () => {
      const other = new Error('boom');
      expect(() => rethrowIfNameCollision(other)).toThrow(other);
    });
  });

  describe('isUniqueViolation', () => {
    it('true for a 23505 QueryFailedError whose constraint matches', () => {
      const err = makePgError({ code: '23505', constraint: 'uq_template_reports_open_per_user' });
      expect(isUniqueViolation(err, 'uq_template_reports_open_per_user')).toBe(true);
    });

    it('false when the constraint name differs', () => {
      const err = makePgError({ code: '23505', constraint: 'some_other_constraint' });
      expect(isUniqueViolation(err, 'uq_template_reports_open_per_user')).toBe(false);
    });

    it('false when the code is not 23505 (e.g. a foreign-key violation, 23503)', () => {
      const err = makePgError({ code: '23503', constraint: 'uq_template_reports_open_per_user' });
      expect(isUniqueViolation(err, 'uq_template_reports_open_per_user')).toBe(false);
    });

    it('false for a non-QueryFailedError value (e.g. a plain Error or a thrown string)', () => {
      expect(isUniqueViolation(new Error('boom'), 'uq_template_reports_open_per_user')).toBe(false);
      expect(isUniqueViolation('boom', 'uq_template_reports_open_per_user')).toBe(false);
      expect(isUniqueViolation(undefined, 'uq_template_reports_open_per_user')).toBe(false);
    });
  });
});
