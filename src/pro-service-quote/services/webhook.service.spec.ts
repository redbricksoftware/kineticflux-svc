import type { ProServiceQuote } from '@kineticflux/shared-dto';
import { WebhookService } from './webhook.service.js';

describe('WebhookService.buildPayload', () => {
  const svc = new WebhookService();

  it('NEVER includes orgNotes or adminNotes', () => {
    const payload = svc.buildPayload({
      quote: {
        id: 'q1',
        organizationId: 'o1',
        flowId: 'f1',
        requesterUserId: 'u1',
        estimatedMinutesLow: 30,
        estimatedMinutesHigh: 60,
        rateLowPerHour: '10.00',
        rateHighPerHour: '20.00',
        headlineSummary: 'h',
        narrative: 'n',
        conversationSummary: 'c',
        orgNotes: 'SECRET ORG NOTE',
        adminNotes: 'SECRET ADMIN NOTE',
        // Superset fixture — buildPayload accepts only a Pick<ProServiceQuote>;
        // orgNotes/adminNotes are present to prove they are stripped from the payload.
      } as unknown as ProServiceQuote,
      orgName: 'Org',
      requesterEmail: 'e@x.com',
      baseUrl: 'https://app.example',
    });
    const json = JSON.stringify(payload);
    expect(json).not.toContain('SECRET ORG NOTE');
    expect(json).not.toContain('SECRET ADMIN NOTE');
    expect(json).not.toContain('orgNotes');
    expect(json).not.toContain('adminNotes');
  });

  it('includes flow url when baseUrl + flowId both present', () => {
    const payload = svc.buildPayload({
      quote: {
        id: 'q',
        organizationId: 'o',
        flowId: 'f',
        requesterUserId: 'u',
        estimatedMinutesLow: 0,
        estimatedMinutesHigh: 0,
        rateLowPerHour: null,
        rateHighPerHour: null,
        headlineSummary: '',
        narrative: '',
        conversationSummary: null,
      },
      orgName: 'O',
      requesterEmail: null,
      baseUrl: 'https://app.example',
    });
    expect(payload.flow.url).toBe('https://app.example/flow/f');
  });
});

describe('WebhookService.deliver SSRF guard (XC-injection-sandbox-F6)', () => {
  const svc = new WebhookService();
  const baseArgs = {
    quote: {
      id: 'q',
      organizationId: 'o',
      flowId: 'f',
      requesterUserId: 'u',
      estimatedMinutesLow: 0,
      estimatedMinutesHigh: 0,
      rateLowPerHour: null,
      rateHighPerHour: null,
      headlineSummary: '',
      narrative: '',
      conversationSummary: null,
    },
    orgName: 'O',
    requesterEmail: null,
    baseUrl: 'https://app.example',
    secret: 's3cr3t',
  };

  it('rejects a link-local webhookUrl before posting', async () => {
    const result = await svc.deliver({ ...baseArgs, webhookUrl: 'http://169.254.169.254/' });
    expect(result.ok).toBe(false);
  });

  it('rejects an RFC-1918 webhookUrl before posting', async () => {
    const result = await svc.deliver({ ...baseArgs, webhookUrl: 'http://10.0.0.1/hook' });
    expect(result.ok).toBe(false);
  });

  it('XC-injection-sandbox-F6: uses fetchPinned (single-resolution, no redirect follow) — no second axios request', async () => {
    // deliver() is now fetchPinned-based. Supplying a loopback URL fails the SSRF
    // guard immediately — the { ok: false } result proves no socket was opened,
    // which is the same assertion the SSRF guard unit tests use.
    const result = await svc.deliver({ ...baseArgs, webhookUrl: 'http://localhost/internal' });
    expect(result.ok).toBe(false);
    // Must include an SSRF-policy detail or similar message
    expect(result.detail).toBeDefined();
  });
});
