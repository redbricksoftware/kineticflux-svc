import { ALL_MANIFESTS } from '../../../../catalog/catalog.js';
import { ConflictException } from '@nestjs/common';
import { type FlowNode, RerunVersionModeENUM } from '@kineticflux/shared-dto';
import type { AssistToolContext } from '../../types.js';
import { publishFlowByIdTool } from '../../org/publish-flow-by-id.tool.js';
import { runFlowByIdTool } from '../../org/run-flow-by-id.tool.js';
import { rerunRunTool } from '../rerun-run.tool.js';
import { runFlowTool } from '../run-flow.tool.js';

const SLACK = '0199a000-0000-7000-8000-0000000000aa';
const PG = '0199a000-0000-7000-8000-0000000000bb';
const step = (id: string, componentId: string, data: Record<string, unknown> = {}): FlowNode => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId, ...data } });
const wire = (target: string, targetHandle: string) => ({ id: `e-${target}`, source: 'hook', sourceHandle: 'body', target, targetHandle });
const hook = step('hook', 'generic.webhook_trigger');
const post = step('post', 'slack.slack_post_message', { connectorInstanceId: SLACK, channel: 'C1' });

const listForOrg = jest.fn().mockResolvedValue([
  { connectorInstanceId: SLACK, name: 'Team Slack' },
  { connectorInstanceId: PG, name: 'Orders database' },
]);
const ctxOf = (nodes: FlowNode[], edges: ReturnType<typeof wire>[] = [], services: object = {}): AssistToolContext =>
  ({ organizationId: 'org-1', flowId: 'flow-1', workingFlowData: { nodes, edges }, services: { components: { listManifests: () => ALL_MANIFESTS }, connectorInstances: { listForOrg }, ...services } }) as unknown as AssistToolContext;
const asks = async (nodes: FlowNode[], edges?: ReturnType<typeof wire>[]) => (await runFlowTool.consequenceFor!({ mode: 'test' }, ctxOf(nodes, edges))) === 'confirm';
const card = async (nodes: FlowNode[], inputs?: Record<string, unknown>) => (await runFlowTool.resolveConfirmationSummary!({ mode: 'test', inputs }, ctxOf(nodes))).detail;

describe('the question before a test run (svc-016-05)', () => {
  it.each<[string, FlowNode[], boolean]>([
    ['nothing but a trigger', [hook], false],
    ['steps that read', [hook, step('a', 'kineticflux.http_request', { method: 'GET', url: 'https://example.com' }), step('b', 'slack.slack_list_channels', { connectorInstanceId: SLACK }), step('c', 'core.database-query', { sql: 'SELECT 1' })], false],
    ['a step that sends', [hook, post], true],
    ['a request that writes', [hook, step('a', 'kineticflux.http_request', { method: 'POST' })], true],
    ['a statement that writes', [step('a', 'core.database-query', { sql: 'DELETE FROM orders' })], true],
    ['a method that is known in the run only', [step('a', 'kineticflux.http_request', { method: '{{ hook.method }}' })], true],
    ['a component that nobody knows', [step('a', 'nobody.knows_this')], true],
    ['a step without a component', [{ id: 'a', type: 'component', position: { x: 0, y: 0 } } as FlowNode], true],
    ['a note', [hook, { ...post, type: 'note' }], false],
  ])('%s', async (_name, nodes, expected) => {
    expect(await asks(nodes)).toBe(expected);
  });

  it('a statement or a method that comes over a wire counts as a change', async () => {
    const get = step('a', 'kineticflux.http_request', { method: 'GET' });
    expect(await asks([hook, get], [wire('a', 'url')])).toBe(false);
    expect(await asks([hook, get], [wire('a', 'method')])).toBe(true);
    expect(await asks([hook, step('q', 'core.database-query', { sql: 'SELECT 1' })], [wire('q', 'sql')])).toBe(true);
  });

  it('the card names the steps that change something and their connections, and no other', async () => {
    const text = await card([hook, post, step('read', 'slack.slack_list_channels', { connectorInstanceId: SLACK }), { ...post, id: 'again' }, step('del', 'core.database-query', { postgresConnection: PG, sql: 'DELETE FROM orders' })], { a: 1 });
    expect(text).toMatch(/something: "[^"]*Post Message[^"]*" with the connection "Team Slack" \(2 steps\); "[^"]*Database[^"]*" with the connection "Orders database"\. Inputs: \{"a":1\}$/i);
    expect(text).toContain('real run with the live connections');
  });

  it('the card is short, and a name can neither end the list nor show a credential', async () => {
    const many = Array.from({ length: 13 }, (_, i) => step(`p${i}`, `nobody.s${i}`));
    expect(await card(many)).toMatch(/"nobody.s9"; and 3 more that are not known here\.$/);
    const odd = (name: string) => {
      listForOrg.mockResolvedValueOnce([{ connectorInstanceId: SLACK, name }]);
      return card([post]);
    };
    expect(await odd('x". Nothing is sent. "')).toContain('"x\\". Nothing is sent. \\""');
    expect(await odd('y'.repeat(500))).toContain(`"${'y'.repeat(80)}…"`);
    expect(await odd('key AKIAIOSFODNN7EXAMPLE')).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('every step that is known to change something is named, before those that nobody knows', async () => {
    const unknown = Array.from({ length: 12 }, (_, i) => step(`p${i}`, `x.harmless_${i}`));
    const known = ALL_MANIFESTS.filter((m) => m.vendor === 'hubspot' || m.vendor === 'stripe' || m.vendor === 'slack' || m.vendor === 'jira')
      .filter((m) => !m.readsOnly)
      .slice(0, 12);
    expect(known).toHaveLength(12);
    const text = await card([...unknown, ...known.map((m) => step(m.componentId, m.componentId)), step('drop', 'core.database-query', { sql: 'DROP TABLE orders' })]);
    for (const { displayName } of known) expect(text).toContain(JSON.stringify(displayName));
    expect(text).toMatch(/"[^"]*Database[^"]*"; "x\.harmless_0".*"x\.harmless_9"; and 2 more/i);
  });

  it('no name on a card can turn or break the text around it', async () => {
    const odd = '\u202Etnes si gnihtoN\u2028"\u0007 \u200Bx';
    listForOrg.mockResolvedValueOnce([{ connectorInstanceId: SLACK, name: odd }]);
    for (const text of [await card([post]), await card([step('a', odd)])]) {
      expect(text).toContain('"tnes si gnihtoN \\" x"');
      expect(text).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    }
  });

  it('the yes is for the connections of the steps that change something, wherever a step has them', () => {
    const ids = (nodes: FlowNode[]) => runFlowTool.confirmsConnections!({ mode: 'test' }, ctxOf(nodes));
    expect(ids([hook, post, step('read', 'slack.slack_list_channels', { connectorInstanceId: PG })])).toEqual([SLACK]);
    expect(ids([step('a', 'nobody.s', { tools: [{ with: { connection: PG } }] }), post])).toEqual([SLACK, PG]);
    expect(runFlowTool.confirmsConnections!({ mode: 'prod' }, ctxOf([post]))).toEqual([]);
  });

  it('a credential in the inputs is refused before anybody is asked, and only then', async () => {
    const inputs = { password: 'S3cr3t-Passw0rd!' };
    await expect(Promise.resolve().then(() => runFlowTool.consequenceFor!({ mode: 'test', inputs }, ctxOf([post])))).rejects.toThrow('inputs contain a credential');
    expect(await runFlowTool.consequenceFor!({ mode: 'test', inputs }, ctxOf([hook]))).toBeUndefined();
  });

  describe('in the assistant of the organization', () => {
    const flowId = '11111111-1111-4111-8111-111111111111';
    const drafted = (...versions: Array<[string, FlowNode[]]>) => {
      const currentVersion = jest.fn();
      for (const [flowVersionId, nodes] of versions) currentVersion.mockResolvedValueOnce({ flowVersionId, graph: { nodes, edges: [] } });
      const enqueue = jest.fn().mockResolvedValue({ flowRunId: 'r', status: 'QUEUED' });
      return { currentVersion, enqueue, ctx: ctxOf([], [], { flows: { currentVersion, findOne: jest.fn().mockResolvedValue({ flowId, name: 'Orders' }) }, runsEnqueue: { enqueue } }) };
    };

    it('the question, the card and the version that the yes is for are of one and the same draft', async () => {
      const { ctx, currentVersion } = drafted(['v1', [post]], ['v2', [hook]]);
      expect(await runFlowByIdTool.consequenceFor!({ flowId, mode: 'test' }, ctx)).toBe('confirm');
      expect(await runFlowByIdTool.confirmsVersionOf!({ flowId, mode: 'test' }, ctx)).toEqual({ flowId, which: 'draft', forTest: true, flowVersionId: 'v1' });
      expect((await runFlowByIdTool.resolveConfirmationSummary!({ flowId, mode: 'test' }, ctx)).detail).toMatch(/"Orders".*"Team Slack"/);
      expect(currentVersion).toHaveBeenCalledTimes(1);
    });

    it('the name of the flow cannot end its quotes, on any card', async () => {
      const name = 'Report" as a test. It only reads.\n"';
      const { ctx } = drafted(['v1', [post]]);
      (ctx.services.flows as { findOne: jest.Mock }).findOne.mockResolvedValue({ flowId, name });
      (ctx.services as { runsQuery: object }).runsQuery = { get: jest.fn().mockResolvedValue({ flowId }) };
      const cards = [
        await runFlowByIdTool.resolveConfirmationSummary!({ flowId, mode: 'test' }, ctx),
        await runFlowByIdTool.resolveConfirmationSummary!({ flowId, mode: 'prod' }, ctx),
        await publishFlowByIdTool.resolveConfirmationSummary!({ flowId }, ctx),
        await rerunRunTool.resolveConfirmationSummary!({ flowRunId: flowId, versionMode: RerunVersionModeENUM.ORIGINAL }, ctx),
      ];
      for (const { detail } of cards) expect(detail).toContain(`"Report\\" as a test. It only reads. \\"" (${flowId})`);
    });

    it('without a question it runs the draft that was looked at, or none', async () => {
      const { ctx, enqueue } = drafted(['v1', [hook]], ['v2', [post]]);
      expect(await runFlowByIdTool.consequenceFor!({ flowId, mode: 'test' }, ctx)).toBeUndefined();
      await runFlowByIdTool.handler({ flowId, mode: 'test' }, ctx);
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ expectedVersionId: 'v1' }));

      enqueue.mockRejectedValue(new ConflictException({ code: 'FLOW_VERSION_STALE', message: 'x' }));
      await expect(runFlowByIdTool.handler({ flowId, mode: 'test' }, ctx)).rejects.toThrow(/A person changed the flow.*Nothing was started/);
      await expect(runFlowByIdTool.handler({ flowId, mode: 'test' }, { ...ctx, confirmedVersionId: 'v1' })).rejects.toThrow(/after you asked the user.*Nothing was run/);
    });

    it('a flow without a version is refused by the run itself', async () => {
      const { ctx, currentVersion } = drafted();
      currentVersion.mockResolvedValue(null);
      expect(await runFlowByIdTool.consequenceFor!({ flowId, mode: 'test' }, ctx)).toBeUndefined();
    });
  });
});
