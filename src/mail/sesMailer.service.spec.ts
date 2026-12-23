import { jest as jestEsm } from '@jest/globals';

// Mock @aws-sdk/client-ses so no real network call is made; capture the
// constructor input and the command sent to `send` (mirrors
// s3-artifact-store.service.spec.ts's AWS SDK mocking convention).
const sendMock = jest.fn();
const sesClientCtorMock = jest.fn();
const SendEmailCommandMock = jest.fn().mockImplementation((input: unknown) => ({ __command: 'SendEmailCommand', input }));

jestEsm.unstable_mockModule('@aws-sdk/client-ses', () => ({
  SESClient: jest.fn().mockImplementation((config: unknown) => {
    sesClientCtorMock(config);
    return { send: sendMock };
  }),
  SendEmailCommand: SendEmailCommandMock,
}));

const { SesMailerService } = await import('./sesMailer.service.js');
const { EmailTemplateService } = await import('./emailTemplate.service.js');
const { AWS_CONNECTION_TIMEOUT_MS, AWS_REQUEST_TIMEOUT_MS, AWS_MAX_ATTEMPTS } = await import('../shared/aws/awsClientBounds.js');

const ENV_KEYS = ['AWS_REGION', 'MAIL_FROM_ADDRESS'] as const;

function withEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
}

/** The `SendEmailCommandInput` passed to the most recent `new SendEmailCommand(...)` call. */
function lastCommandInput(): unknown {
  const calls = SendEmailCommandMock.mock.calls as unknown[][];
  return calls[calls.length - 1][0];
}

describe('SesMailerService', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('throws when AWS_REGION is unset', () => {
      withEnv({ MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
      expect(() => new SesMailerService(new EmailTemplateService())).toThrow(/AWS_REGION/);
      expect(sesClientCtorMock).not.toHaveBeenCalled();
    });

    it('throws when MAIL_FROM_ADDRESS is unset', () => {
      withEnv({ AWS_REGION: 'us-east-1' });
      expect(() => new SesMailerService(new EmailTemplateService())).toThrow(/MAIL_FROM_ADDRESS/);
    });

    it('constructs SESClient from the region — no explicit credentials (default AWS provider chain / IAM role)', () => {
      withEnv({ AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
      new SesMailerService(new EmailTemplateService());
      expect(sesClientCtorMock).toHaveBeenCalledWith(expect.objectContaining({ region: 'us-east-1' }));
      const ctorCalls = sesClientCtorMock.mock.calls as unknown[][];
      const config = ctorCalls[0][0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('credentials');
    });

    // RES-SVC-10: this client shipped with smithy's defaults — no request
    // timeout at all — so a stalled SES socket held the awaiting caller
    // (password reset, invite) until OS TCP teardown.
    it('bounds outbound SES IO with the shared AWS client bounds', () => {
      withEnv({ AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
      new SesMailerService(new EmailTemplateService());
      expect(sesClientCtorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          requestHandler: { connectionTimeout: AWS_CONNECTION_TIMEOUT_MS, requestTimeout: AWS_REQUEST_TIMEOUT_MS, throwOnRequestTimeout: false },
          maxAttempts: AWS_MAX_ATTEMPTS,
        }),
      );
      // The bound has to actually bound something.
      expect(AWS_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
      expect(AWS_CONNECTION_TIMEOUT_MS).toBeGreaterThan(0);
    });
  });

  describe('send', () => {
    beforeEach(() => {
      withEnv({ AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
    });

    it('issues exactly one SendEmailCommand with the sanitized subject', async () => {
      const svc = new SesMailerService(new EmailTemplateService());
      sendMock.mockResolvedValueOnce({ MessageId: 'abc123' });

      await svc.send({ to: 'user@example.com', subject: 'Reset\r\nBcc: attacker@evil.com', body: 'Click here to reset.' });

      expect(SendEmailCommandMock).toHaveBeenCalledTimes(1);
      expect(sendMock).toHaveBeenCalledTimes(1);
      const input = lastCommandInput() as { Message: { Subject: { Data: string } } };
      expect(input.Message.Subject.Data).toBe('Reset Bcc: attacker@evil.com');
    });

    it('sends the plain body as a single Text part (no Html) — backward compatible with existing plain-text callers', async () => {
      const svc = new SesMailerService(new EmailTemplateService());
      sendMock.mockResolvedValueOnce({ MessageId: 'abc123' });

      await svc.send({ to: 'user@example.com', subject: 'Subject', body: 'line one\n\nline two' });

      const input = lastCommandInput() as { Message: { Body: Record<string, unknown> } };
      expect(input.Message.Body).toEqual({ Text: { Data: 'line one\n\nline two', Charset: 'UTF-8' } });
    });

    it('sets Source from MAIL_FROM_ADDRESS and Destination from the sanitized `to`', async () => {
      const svc = new SesMailerService(new EmailTemplateService());
      sendMock.mockResolvedValueOnce({ MessageId: 'abc123' });

      await svc.send({ to: 'user@example.com\r\nBcc: x@evil.com', subject: 'Subject', body: 'Body' });

      const input = lastCommandInput() as { Source: string; Destination: { ToAddresses: string[] } };
      expect(input.Source).toBe('noreply@kineticflux.com');
      expect(input.Destination.ToAddresses).toEqual(['user@example.com Bcc: x@evil.com']);
    });

    it('rethrows when SES send() rejects', async () => {
      const svc = new SesMailerService(new EmailTemplateService());
      sendMock.mockRejectedValueOnce(new Error('ses unavailable'));

      await expect(svc.send({ to: 'user@example.com', subject: 'Subject', body: 'Body' })).rejects.toThrow('ses unavailable');
    });
  });

  describe('sendTemplate', () => {
    beforeEach(() => {
      withEnv({ AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
    });

    it('renders via EmailTemplateService and sends a multipart (Html + Text) message', async () => {
      const templateService = new EmailTemplateService();
      const svc = new SesMailerService(templateService);
      sendMock.mockResolvedValueOnce({ MessageId: 'abc123' });

      await svc.sendTemplate('user@example.com', 'Credit alert', 'credit-threshold', {
        orgName: 'Acme Corp',
        periodKey: '2026-07',
        percent: 80,
        spentCredits: '80',
        allotmentCredits: '100',
      });

      expect(sendMock).toHaveBeenCalledTimes(1);
      const input = lastCommandInput() as { Message: { Body: { Html: { Data: string }; Text: { Data: string } } } };
      expect(input.Message.Body.Html.Data).toContain('Acme Corp');
      expect(input.Message.Body.Text.Data.length).toBeGreaterThan(0);
    });

    it('rethrows when SES send() rejects', async () => {
      const svc = new SesMailerService(new EmailTemplateService());
      sendMock.mockRejectedValueOnce(new Error('ses unavailable'));

      await expect(svc.sendTemplate('user@example.com', 'Subject', 'credit-threshold', { orgName: 'Acme' })).rejects.toThrow('ses unavailable');
    });
  });
});
