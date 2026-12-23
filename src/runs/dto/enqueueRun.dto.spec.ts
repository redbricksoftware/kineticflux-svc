import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { EnqueueRunRequestDTO } from './enqueueRun.dto.js';

describe('EnqueueRunRequestDTO', () => {
  const wrong = (body: object) => validateSync(plainToInstance(EnqueueRunRequestDTO, body)).map((e) => e.property);

  it('has a limit for the numbers: the database refuses larger ones with a 500 (svc-094-03)', () => {
    expect(wrong({ timeoutSeconds: 86_400, maxRetries: 10 })).toEqual([]);
    expect(wrong({ timeoutSeconds: 86_401, maxRetries: 11 })).toEqual(['timeoutSeconds', 'maxRetries']);
  });
});
