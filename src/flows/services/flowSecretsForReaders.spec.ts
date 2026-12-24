import { Controller, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { firstValueFrom, of, toArray } from 'rxjs';
import type { ActingRequest } from '../../auth/services/permission-evaluator.js';
import { FlowSecretsForReadersInterceptor, ServesTemplates } from './flowSecretsForReaders.js';

const ORG = 'org-1';
const FLOW = '/organizations/:orgId/flows/:flowId';
const RUN = '/organizations/:orgId/runs/:flowRunId';
const step = (data: object) => ({ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data });
const graph = () => ({ nodes: [step({ componentId: 'generic.webhook_trigger', apiKey: 'hunter2', samplePayload: '{}' })], edges: [] });
const HIDDEN = { nodes: [step({ componentId: 'generic.webhook_trigger', apiKey: '[REDACTED]', samplePayload: '{}' })], edges: [] };
const may = (...permissions: PermissionENUM[]) => [{ organizationId: ORG, permissions }];
const READER = { sub: 'u', userPermissions: may(PermissionENUM.FLOW_READ) };
const EDITOR = { sub: 'e', userPermissions: may(PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT) };

@Controller()
class Flows {}
@ServesTemplates()
@Controller()
class Templates {}

describe('FlowSecretsForReadersInterceptor', () => {
  const interceptor = new FlowSecretsForReadersInterceptor(ALL_MANIFESTS, new Reflector());
  const all = (request: ActingRequest, path: string, answers: unknown[], controller: unknown = Flows, params: object = { orgId: ORG }) => {
    const context = { getType: () => 'http', getHandler: () => () => undefined, getClass: () => controller, switchToHttp: () => ({ getRequest: () => ({ ...request, params, route: { path } }) }) } as unknown as ExecutionContext;
    return firstValueFrom(interceptor.intercept(context, { handle: () => of(...answers) }).pipe(toArray()));
  };
  const one = async (...[request, path, answer, controller, params]: [ActingRequest, string, unknown, unknown?, object?]) => (await all(request, path, [answer], controller, params))[0];

  it('hides them wherever a graph stands in an answer, and leaves the original as it is', async () => {
    const stored = { flowId: 'f', items: [{ draftVersion: { data: graph() } }], changed: { step: graph().nodes[0] } };
    expect(await one({ user: READER }, FLOW, stored)).toEqual({ flowId: 'f', items: [{ draftVersion: { data: HIDDEN } }], changed: { step: HIDDEN.nodes[0] } });
    expect(stored.items[0].draftVersion.data).toEqual(graph());
  });

  it('hides the address of the webhook of a flow, and no other field of that name', async () => {
    const answer = { flowId: 'f', webhookUrl: 'https://hooks.example.com/T0/token', settings: { webhookUrl: 'https://quotes.example.com' }, none: { flowId: 'g', webhookUrl: null } };
    expect(await one({ user: READER }, FLOW, answer)).toEqual({ ...answer, webhookUrl: '[REDACTED]' });
    expect(await one({ user: EDITOR }, FLOW, answer)).toEqual(answer);
  });

  it('goes by the person who acts: an editor, somebody impersonated, an editor of another organization', async () => {
    expect(await one({ user: EDITOR }, FLOW, graph())).toEqual(graph());
    const impersonating = { user: EDITOR, impersonation: { effectiveUserId: 'u', effectiveUserPermissions: READER.userPermissions } };
    expect(await one(impersonating, FLOW, graph())).toEqual(HIDDEN);
    expect(await one({ user: EDITOR }, FLOW, graph(), Flows, { orgId: 'org-2' })).toEqual(HIDDEN);
  });

  it('hides them from the staff, whatever they may do', async () => {
    const staff = { sub: 's', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN] }] };
    expect(await one({ user: staff }, '/platform/flows/:orgId/:flowId', { data: graph() })).toEqual({ data: HIDDEN });
  });

  it('changes nothing for a machine, which has no user, and nothing in a template, which is sent back when it is edited', async () => {
    expect(await one({}, '/internal/runs/:flowRunId', graph())).toEqual(graph());
    expect(await one({ user: READER }, '/organizations/:orgId/templates/:templateId', graph(), Templates)).toEqual(graph());
  });

  it('hides them in each message of a stream', async () => {
    expect(await all({ user: READER }, FLOW, [{ data: graph() }, { data: 'x' }])).toEqual([{ data: HIDDEN }, { data: 'x' }]);
  });

  it('hides them in what a run was given and gave, and only there', async () => {
    const run = {
      inputs: { apiKey: 'in', id: 'a8aec43384f447ed84390e8e42c2e089' },
      result: { outputs: { n1: { access_token: 'out', city: 'Bern' } } },
      error: { message: 'refused: ghp_abcdefghijklmnopqrstuvwxyz0123456789', stack: null },
      vertexConfigHashes: { n1: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08' },
      startedAt: new Date(0),
    };
    expect(await one({ user: READER }, RUN, run)).toEqual({ ...run, inputs: { ...run.inputs, apiKey: '[REDACTED]' }, result: { outputs: { n1: { access_token: '[REDACTED]', city: 'Bern' } } }, error: { message: 'refused: [REDACTED]', stack: null } });
    expect(await one({ user: READER }, '/components', { inputs: [{ apiKey: 'a declaration' }] })).toEqual({ inputs: [{ apiKey: 'a declaration' }] });
  });

  it('judges the input of a step by its component, and a value from another step by its name', async () => {
    const input = { url: 'https://a.example', headers: [{ key: 'Authorization', value: 'Bearer abc' }], formerField: 'x', dynamic: 'shown', token: 'abc' };
    const shown = { ...input, headers: [{ key: 'Authorization', value: '[REDACTED]' }], formerField: '[REDACTED]', token: '[REDACTED]' };
    expect(await one({ user: READER }, `${RUN}/vertices/:vertexId/input`, { input, componentId: 'kineticflux.http_request', wiredInputs: ['dynamic', 'token'] })).toMatchObject({ input: shown });
    expect(await one({ user: READER }, `${RUN}/vertices/:vertexId/input`, { input: null })).toEqual({ input: null });
    // Of a text from another step only the credential is hidden, of one in the configuration all (svc-1023-01).
    const url = 'one line\nhttps://ann:kX9qLmZ2p@a.invalid/x\nanother';
    const of = (wiredInputs: string[]) => one({ user: READER }, `${RUN}/vertices/:vertexId/input`, { input: { url }, componentId: 'kineticflux.http_request', wiredInputs });
    expect(await of(['url'])).toMatchObject({ input: { url: 'one line\nhttps://ann:[REDACTED]@a.invalid/x\nanother' } });
    expect(await of([])).toMatchObject({ input: { url: '[REDACTED]' } });
  });
});
