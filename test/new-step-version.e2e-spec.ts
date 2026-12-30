import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Flow, type FlowGraph, type FlowNode, FlowVersion, PermissionENUM, RoleENUM, Template, TemplateAttributionENUM, TemplateReviewStatusENUM, TemplateScopeENUM } from '@kineticflux/shared-dto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistUndoSnapshot } from '../src/assist/entities/assist-undo-snapshot.entity.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { MANIFEST_BY_ID } from '../src/flows/liveGraph.js';
import { FakeAnthropic, stop, textDelta, toolUse } from './helpers/anthropic-mock.js';
import { bootstrapTestUser, type BootstrappedUser, deleteBootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture, seedOrgAndFlow } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

const LLM = 'kineticflux.llm';
const LIVE = MANIFEST_BY_ID.get(LLM)!.version;
const step = (id: string, componentVersion?: number, componentId = LLM): FlowNode => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId, ...(componentVersion === undefined ? {} : { componentVersion }) } });
const graph = (...nodes: FlowNode[]): FlowGraph => ({ nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
const versions = ({ nodes }: FlowGraph) => Object.fromEntries(nodes.map(({ id, data }) => [id, (data as { componentVersion?: number }).componentVersion ?? null]));

/**
 * A Language Model step without a version runs on a capability tier, which costs credits; one of the live version
 * runs on the own connection. So a new step always gets a version, and a stored one never changes its own.
 */
describe('the version of a step that is sent without one', () => {
  let app: INestApplication, ds: DataSource, org: SeededFixture, editor: BootstrappedUser, anthropic: FakeAnthropic;
  const templates: string[] = [];
  const send = (method: 'patch' | 'post', path: string, body: object = {}) => request(httpServer(app))[method](`/organizations/${org.org.organizationId}/flows${path}`).set('Authorization', `Bearer ${editor.accessToken}`).send(body);
  const stored = async (...graphs: FlowGraph[]) => {
    const organizationId = org.org.organizationId;
    const { flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'stored', isActive: true });
    let draftVersionId = '';
    for (const [i, data] of graphs.entries()) ({ flowVersionId: draftVersionId } = await ds.getRepository(FlowVersion).save({ organizationId, flowId, versionNumber: i + 1, data, createdByUserId: org.seedUserId }));
    await ds.getRepository(Flow).update({ flowId }, { draftVersionId });
    return { flowId, draftVersionId };
  };
  const draftOf = async (flowId: string) => {
    const flow = await ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: org.org.organizationId });
    return (await ds.getRepository(FlowVersion).findOneByOrFail({ flowVersionId: flow.draftVersionId ?? flow.publishedVersionId!, organizationId: org.org.organizationId })).data;
  };
  const save = async (flowId: string, data: FlowGraph) => {
    const res = await send('patch', `/${flowId}`, { data });
    expect([res.status, res.text]).toEqual([200, expect.any(String)]);
    return versions(await draftOf(flowId));
  };
  const create = async (body: object) => {
    const res = await send('post', '', { name: 'new', ...body });
    expect([res.status, res.text]).toEqual([201, expect.any(String)]);
    return draftOf((res.body as { flowId: string }).flowId);
  };
  const template = async (scope: TemplateScopeENUM, nodes: FlowNode[]) => {
    const { templateId } = await ds.getRepository(Template).save(
      ds.getRepository(Template).create({
        scope,
        organizationId: scope === TemplateScopeENUM.PLATFORM ? null : org.org.organizationId,
        name: `t-${randomUUID()}`,
        nodes,
        edges: [],
        ...(scope === TemplateScopeENUM.COMMUNITY ? { reviewStatus: TemplateReviewStatusENUM.LIVE, attribution: TemplateAttributionENUM.ANONYMOUS, publishedByUserId: org.seedUserId } : {}),
      }),
    );
    templates.push(templateId);
    return templateId;
  };

  beforeAll(async () => {
    app = (
      await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(AssistConfigService)
        .useValue({ resolveForOrg: jest.fn().mockResolvedValue({ status: 'OK', provider: 'ANTHROPIC', modelId: 'claude-opus-5-6', apiKey: 'sk-test', baseUrl: null }) })
        .compile()
    ).createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = app.get(DataSource);
    anthropic = new FakeAnthropic();
    app.get(AssistService).setProviderForTest(new AnthropicProvider(anthropic as never));
    org = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    editor = await bootstrapTestUser(ds, org.org.organizationId, app.get(JwtService), [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH], RoleENUM.ADMIN);
  });
  afterAll(async () => {
    const organizationId = org.org.organizationId;
    for (const entity of [AssistUndoSnapshot, AssistMessage, AssistConversation]) await ds.getRepository(entity).delete({ organizationId });
    await ds.getRepository(Flow).update({ organizationId }, { basedOnTemplateId: null });
    for (const templateId of templates) await ds.getRepository(Template).delete({ templateId });
    await deleteSeededOrg(ds, organizationId);
    await deleteBootstrappedUser(ds, editor);
    await app.close();
  });

  it('a new flow, by the API or from a file: the live one, and a version that is given stays', async () => {
    expect(versions(await create({ data: graph(step('none'), step('old', 8)) }))).toEqual({ none: LIVE, old: 8 });
  });

  it.each([TemplateScopeENUM.ORG, TemplateScopeENUM.PLATFORM, TemplateScopeENUM.COMMUNITY])('a flow from a template of the scope %s: the live one', async (scope) => {
    const nodes = [step('none'), step('old', 8)];
    const basedOnTemplateId = await template(scope, nodes);
    expect(Object.values(versions(await create({ data: graph(...nodes), basedOnTemplateId })))).toEqual([LIVE, 8]);
  });

  it('a save: the live one for a new step, and nothing changes at the steps that the flow has', async () => {
    const before = graph(step('none'), step('old', 8));
    const { flowId } = await stored(before);
    expect(await save(flowId, graph(...before.nodes, step('new')))).toEqual({ none: null, old: 8, new: LIVE });
    expect((await draftOf(flowId)).nodes.slice(0, 2)).toEqual(before.nodes);
  });

  it('a save that leaves the version out: the stored one, so no step falls back to a tier', async () => {
    const { flowId } = await stored(graph(step('live', LIVE), step('old', 8), step('reused', 1, 'core.delay')));
    expect(await save(flowId, graph(step('live'), step('old'), step('reused')))).toEqual({ live: LIVE, old: 8, reused: LIVE });
  });

  it('a removed step that comes back is what it was when the flow last had it', async () => {
    const { flowId } = await stored(graph(step('none'), step('old', 7), step('reused', 1, 'core.delay')), graph(step('none'), step('old', 8)), EMPTY_FLOW_GRAPH);
    await stored(graph(step('elsewhere')));
    expect(await save(flowId, graph(step('none'), step('old'), step('reused'), step('elsewhere')))).toEqual({ none: null, old: 8, reused: LIVE, elsewhere: LIVE });
  });

  it('a copy, a publish and a way back leave the stored steps as they are', async () => {
    const nodes = [step('start', 1, 'generic.manual_trigger'), step('wait', undefined, 'core.delay')];
    Object.assign(nodes[1].data, { mode: 'duration', durationMs: 1 });
    const data: FlowGraph = { ...graph(...nodes), edges: [{ id: 'e', source: 'start', sourceHandle: 'trigger', target: 'wait', targetHandle: 'passthrough' }] };
    const { flowId, draftVersionId } = await stored(data);
    const copy = await send('post', `/${flowId}/duplicate`);
    expect([copy.status, versions(await draftOf((copy.body as { flowId: string }).flowId))]).toEqual([201, expect.objectContaining({ wait: null })]);
    for (const path of ['publish', `revert/${draftVersionId}`]) {
      const res = await send('post', `/${flowId}/${path}`);
      expect([path, res.status, res.text]).toEqual([path, 200, expect.any(String)]);
      expect(await draftOf(flowId)).toEqual(data);
    }
  });

  const turn = async (flowId: string, tool: string, args: object) => {
    anthropic.enqueue([toolUse(`toolu_${tool}`, tool, args), stop()], [textDelta('Done.'), stop(1, 1)]);
    const res = await send('post', `/${flowId}/assist/messages`, { text: 'please' });
    expect([res.status, res.text]).toEqual([201, expect.stringContaining('event: done')]);
    return versions(await draftOf(flowId));
  };

  it('the assistant puts a template into the flow: the live one', async () => {
    const templateId = await template(TemplateScopeENUM.ORG, [step('none'), step('old', 8)]);
    const { flowId } = await stored(EMPTY_FLOW_GRAPH);
    expect(Object.values(await turn(flowId, 'apply_template', { templateId }))).toEqual([LIVE, 8]);
  });

  it('the assistant adds a step beside one without a version, and its undo gives back a removed one as it was', async () => {
    const mine = randomUUID();
    const { flowId } = await stored(graph(step(mine)));
    const added = await turn(flowId, 'add_node', { componentId: LLM, position: { x: 1, y: 1 } });
    expect(Object.values(added)).toEqual([null, LIVE]);
    expect(await turn(flowId, 'remove_node', { vertexId: mine })).not.toHaveProperty(mine);
    const undo = await send('post', `/${flowId}/assist/undo`);
    expect([undo.status, undo.text]).toEqual([201, expect.any(String)]);
    expect(versions(await draftOf(flowId))).toEqual(added);
  });

  it('says what is wrong with a version that it does not take, and saves nothing', async () => {
    const { flowId } = await stored(EMPTY_FLOW_GRAPH);
    for (const [node, status, body] of [
      [step('a', LIVE + 1), 409, { code: 'COMPONENT_VERSION_NEWER', errors: [{ nodeId: 'a', from: LIVE + 1, to: LIVE, status: 'newer' }] }],
      [step('a', 0), 422, { errors: [{ code: 'INVALID_TYPE', nodeId: 'a', inputName: 'componentVersion' }] }],
      [step('a', undefined, 'made.up'), 422, { errors: [{ code: 'UNKNOWN_COMPONENT_ID' }] }],
    ] as const) {
      for (const res of [await send('patch', `/${flowId}`, { data: graph(node) }), await send('post', '', { name: 'x', data: graph(node) })]) expect([res.status, res.body as unknown]).toMatchObject([status, body]);
    }
    expect(await ds.getRepository(FlowVersion).countBy({ flowId, organizationId: org.org.organizationId })).toBe(1);
  });
});
