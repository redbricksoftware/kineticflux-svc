import { WebhooksController } from '../controllers/webhooks.controller.js';
import { webhookIngressUrl } from './webhookIngressUrl.js';

// The constant lives in '@nestjs/common/constants', whose subpath has no
// nodenext-resolvable type export — same workaround as
// auth/guards/passwordChangeAllowlist.integration.spec.ts.
const PATH_METADATA = 'path';

const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const TRIGGER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

describe('webhookIngressUrl (SEC-MONDAY-AUD)', () => {
  const ORIGINAL = process.env.PUBLIC_BASE_URL;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = ORIGINAL;
  });

  it('builds the trigger ingress URL from PUBLIC_BASE_URL', () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    expect(webhookIngressUrl(FLOW_ID, TRIGGER_ID)).toBe(`https://api.kineticflux.com/webhooks/${FLOW_ID}/${TRIGGER_ID}`);
  });

  it('does not double a slash when the configured base URL has a trailing one', () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com/';
    expect(webhookIngressUrl(FLOW_ID, TRIGGER_ID)).toBe(`https://api.kineticflux.com/webhooks/${FLOW_ID}/${TRIGGER_ID}`);
  });

  it('is distinct per trigger — that is the whole point of an audience binding', () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    expect(webhookIngressUrl(FLOW_ID, 'trigger-a')).not.toBe(webhookIngressUrl(FLOW_ID, 'trigger-b'));
    expect(webhookIngressUrl('flow-a', TRIGGER_ID)).not.toBe(webhookIngressUrl('flow-b', TRIGGER_ID));
  });

  /**
   * The load-bearing structural guard. An `aud` derived from a path that no
   * longer matches the real route would reject every legitimate monday
   * delivery, so the route is READ off the controller rather than restated.
   */
  it('matches the route WebhooksController actually serves', () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    const controllerPath = Reflect.getMetadata(PATH_METADATA, WebhooksController) as string;
    const handlerPath = Reflect.getMetadata(PATH_METADATA, (WebhooksController.prototype as unknown as Record<string, object>)['handle']) as string;

    const fromRoute = `https://api.kineticflux.com/${controllerPath}/${handlerPath.replace(':flowId', FLOW_ID).replace(':triggerId', TRIGGER_ID)}`;

    expect(webhookIngressUrl(FLOW_ID, TRIGGER_ID)).toBe(fromRoute);
  });

  it('falls back to the local dev base URL when PUBLIC_BASE_URL is unset outside production', () => {
    delete process.env.PUBLIC_BASE_URL;
    expect(webhookIngressUrl(FLOW_ID, TRIGGER_ID)).toBe(`http://localhost:3000/webhooks/${FLOW_ID}/${TRIGGER_ID}`);
  });
});
