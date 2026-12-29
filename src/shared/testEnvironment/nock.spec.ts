/** What the tests rely on from nock. It changed twice with nock 15, and every e2e run failed or ran out of ports. */
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import axios from 'axios';
import nock from 'nock';
import { billingAnswers, installBillingStandIn } from '../../../test/helpers/billingStandIn.js';

const require = createRequire(path.join(process.cwd(), 'package.json'));

it('files that use nock one after the other in a process leave the network as it was', async () => {
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    socket.on('error', () => undefined).once('data', () => socket.end());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'nock-files-')));
  try {
    const { port } = server.address() as AddressInfo;
    const files = ['a', 'b', 'c', 'd'];
    for (const file of files) {
      await writeFile(
        path.join(dir, `${file}.test.mjs`),
        `
        import net from 'node:net';
        import tls from 'node:tls';
        import http from 'node:http';
        const now = [net.Socket.prototype.connect, tls.TLSSocket.prototype._start, tls.TLSSocket.prototype._wrapHandle, http.Agent.prototype.addRequest, http.request, Headers.prototype.set];
        const first = (net[Symbol.for('first')] ??= now);
        it('starts without a patch, and makes one connection', async () => {
          now.forEach((fn, i) => expect(fn).toBe(first[i]));
          await import(${JSON.stringify(require.resolve('nock'))});
          expect(net.Socket.prototype.connect).not.toBe(first[0]);
          await new Promise((resolve) => net.connect(${port}, '127.0.0.1').on('error', resolve).on('close', resolve).resume().write('PING\\r\\n')); // nock waits for the first bytes
        });`,
      );
    }
    await writeFile(path.join(dir, 'jest.config.json'), JSON.stringify({ rootDir: dir, testEnvironment: path.join(process.cwd(), 'test-support/jest-environment.cjs'), transform: {}, testMatch: ['**/*.test.mjs'], watchman: false }));
    const { stderr } = await promisify(execFile)(process.execPath, ['--experimental-vm-modules', require.resolve('jest/bin/jest'), '--config', path.join(dir, 'jest.config.json'), '--runInBand'], { env: { ...process.env, NODE_OPTIONS: '' } }).catch(
      (e: { stderr: string }) => e,
    );
    expect(stderr).toContain(`Tests:       ${files.length} passed, ${files.length} total`);
    expect(connections).toBe(files.length);
  } finally {
    await rm(dir, { recursive: true });
    await new Promise((resolve) => server.close(resolve));
  }
}, 60_000);

describe('the stand-in for billing', () => {
  const check = () => axios.post<Record<string, unknown>>(`${process.env.TOKEN_SVC_BASE_URL ?? 'http://token-svc.test'}/v1/admin/organizations/o/credit/check`, {}, { timeout: 5_000 });
  beforeEach(() => {
    nock.disableNetConnect();
    installBillingStandIn();
  });
  afterEach(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it('says that there are credits', async () => {
    expect((await check()).data).toMatchObject({ canProceed: true, remainingCredits: '100000' });
  });
  it('can also not answer', async () => {
    billingAnswers('no answer');
    await expect(check()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
});
