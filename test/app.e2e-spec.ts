import { Test, TestingModule } from '@nestjs/testing';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from './../src/app.module.js';
import { httpServer } from './helpers/http.js';

describe('AppController (e2e)', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
  });

  it('/ (GET)', () => {
    return request(httpServer(app)).get('/').expect(200).expect('Hello World!');
  });

  afterEach(async () => {
    await app.close();
  });
});
