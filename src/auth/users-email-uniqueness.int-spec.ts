import { config as loadEnv } from 'dotenv';
loadEnv();

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../app.module.js';

/**
 * H3 — case-insensitive email uniqueness, proven at the TypeORM/DB layer.
 * Requires the CaseInsensitiveEmailUnique migration (functional unique index on
 * LOWER(emailOrUserName)). Run via `npm run test:int`.
 */
describe('users email uniqueness — H3 (case-insensitive)', () => {
  let moduleRef: TestingModule;
  let userRepo: Repository<User>;
  const created: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          database: process.env.DB_NAME ?? 'kineticflux',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([User]),
      ],
    }).compile();
    userRepo = moduleRef.get(getRepositoryToken(User));
  });

  afterAll(async () => {
    if (created.length) await userRepo.delete(created);
    await moduleRef?.close();
  });

  it('rejects a second account whose email differs only in case', async () => {
    const suffix = `${Date.now()}`;
    const first = await userRepo.save(userRepo.create({ emailOrUserName: `Jane.${suffix}@Acme.com`, name: 'Jane' }));
    created.push(first.userId);

    await expect(
      userRepo.save(userRepo.create({ emailOrUserName: `jane.${suffix}@acme.com`, name: 'Jane Lower' })),
    ).rejects.toBeInstanceOf(QueryFailedError);
  });

  it('LOWER(emailOrUserName) lookup finds the row regardless of input case', async () => {
    const suffix = `${Date.now()}`;
    const email = `Mixed.${suffix}@Example.com`;
    const saved = await userRepo.save(userRepo.create({ emailOrUserName: email, name: 'Mixed' }));
    created.push(saved.userId);

    for (const probe of [email.toLowerCase(), email.toUpperCase(), email]) {
      const found = await userRepo
        .createQueryBuilder('u')
        .where('LOWER(u.emailOrUserName) = LOWER(:email)', { email: probe })
        .getOne();
      expect(found?.userId).toBe(saved.userId);
    }
  });
});
