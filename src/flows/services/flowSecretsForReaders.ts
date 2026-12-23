import { type CallHandler, type ExecutionContext, Inject, Injectable, type NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type BlankedFieldDTO, type ComponentManifestDTO, type FlowNode, PermissionENUM } from '@kineticflux/shared-dto';
import { map, type Observable } from 'rxjs';
import { isDeepStrictEqual } from 'node:util';
import { componentInputs, hideSecretsInField, hideSecretsInStep, hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';
import { redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { type ActingRequest, actingUserOf, evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';

const SERVES_TEMPLATES = 'servesTemplates';
/**
 * For the controllers of templates. A template is stored without credentials (`applyBlanking`), and
 * whoever edits one sends back the graph that was shown: marks in it would be stored.
 */
export const ServesTemplates = () => SetMetadata(SERVES_TEMPLATES, true);

type Row = Record<string, unknown>;
type Manifests = ReadonlyArray<ComponentManifestDTO>;

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value) as null);
/** A step of a graph, wherever it stands: in a flow, a version, the snapshot of a run. */
const isStep = (value: Row): value is Row & { data: Row } => isRow(value.data) && (typeof value.data.componentId === 'string' || value.type === 'component');

/** Whether the person who acts may edit the flows of the organization, and so sees the credentials in them. */
export function mayEditFlowsOf(request: ActingRequest, organizationId: string | null): boolean {
  const user = actingUserOf(request);
  return user !== undefined && evaluateUserPermissions(user, organizationId, { requireAny: [PermissionENUM.FLOW_EDIT] });
}

/** The fields of a graph that people who may not edit the flow see only as a mark, or with one inside. */
export function fieldsHiddenFromReaders(nodes: readonly FlowNode[], manifests: Manifests): BlankedFieldDTO[] {
  const inputsOf = componentInputs(manifests);
  return nodes.flatMap((node) => {
    const step = node as unknown as Row;
    if (!isStep(step)) return [];
    const shown = hideSecretsInStep(step.data, inputsOf);
    return Object.keys(shown)
      .filter((name) => !isDeepStrictEqual(shown[name], step.data[name]))
      .map((fieldName) => ({ nodeId: node.id, fieldName }));
  });
}

/** The words that no name gives away are looked at one by one, so that the others stay. */
function hideInMessage(text: string): unknown {
  const hide = (part: string): unknown => hideSecretsInValue(part, undefined, true);
  const known = redactSecretsFromText(text);
  const hidden = hide(known);
  return hidden === SECRET_REDACTION_SENTINEL ? hide(known.replace(/\S+/g, (word) => (hide(word) === SECRET_REDACTION_SENTINEL ? SECRET_REDACTION_SENTINEL : word))) : hidden;
}

/** The message of an error, or of a log, stays readable, without the credential in it. */
export const hideInError = (value: unknown): unknown => {
  if (typeof value === 'string') return hideInMessage(value);
  if (Array.isArray(value)) return value.map(hideInError);
  return isRow(value) ? hideSecretsInValue(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideInError(v)])), undefined, true) : value;
};

/** What a run was given and gave, by the name under which an answer carries it. */
const RUN_DATA = new Map<string, (value: unknown) => unknown>([
  ['inputs', (value) => hideSecretsInValue(value, undefined, true)],
  ['error', hideInError],
  ...['result', 'seedOutputs', 'output', 'outputPayload'].map((name) => [name, (value: unknown) => hideSecretsInValue(value)] as const),
]);

/** A copy of an answer without the credentials in its graphs and, if it is `aboutRuns`, in what steps received and gave. */
export function withoutFlowSecrets(answer: unknown, manifests: Manifests, aboutRuns: boolean): unknown {
  const inputsOf = componentInputs(manifests);
  /** What a step received: its own configuration, and values of other steps under the names in `wiredInputs`. */
  const received = (input: Row, componentId: unknown, isWired: (name: string) => boolean): Row => {
    const own = hideSecretsInStep({ componentId, ...input }, inputsOf);
    const declared = new Map(inputsOf.get(componentId as string)?.map((i) => [i.name, i]));
    return Object.fromEntries(Object.entries(input).map(([name, value]) => [name, !isWired(name) ? own[name] : declared.has(name) ? hideSecretsInField(declared.get(name), value).hidden : hideSecretsInValue(value, name)]));
  };
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isRow(value)) return value;
    if (isStep(value)) return { ...value, data: hideSecretsInStep(value.data, inputsOf) };
    const shown = (name: string, part: unknown): unknown => {
      if (!aboutRuns) return visit(part);
      if (name === 'input' && isRow(part)) return received(part, value.componentId, (input) => (value.wiredInputs as string[] | undefined)?.includes(input) ?? false);
      if (name === 'inputPayload' && isRow(part)) return received(part, value.componentId, () => true);
      return (RUN_DATA.get(name) ?? visit)(part);
    };
    return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, shown(name, part)]));
  };
  return visit(answer);
}

/**
 * The one place through which a graph, and what a run received and gave, leaves svc for a person.
 *
 * The credentials in them, such as the `apiKey` of a webhook trigger, are for those who may edit the
 * flow (svc-933-05, svc-941-01). Everybody else gets a mark in their place, whatever route answers, so
 * a new route needs no call of its own. Only the answer is changed, never what is stored or executed.
 * On the pages of the platform they are hidden from everybody.
 *
 * It does not see an answer that a handler writes itself (`@Res()`): the events of a run are cleaned
 * by `runEventForViewers`, MCP results by the dispatcher. Machines (runner, agents) have no `request.user`.
 */
@Injectable()
export class FlowSecretsForReadersInterceptor implements NestInterceptor {
  constructor(
    @Inject(COMPONENT_MANIFESTS_TOKEN) private readonly manifests: Manifests,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<ActingRequest & { params?: Record<string, string>; route?: { path?: string } }>();
    const user = actingUserOf(request);
    const path = `${request.route?.path ?? ''}/`;
    const mayEdit = !path.includes('/platform/') && mayEditFlowsOf(request, request.params?.orgId ?? null);
    if (!user || mayEdit || this.reflector.getAllAndOverride<boolean | undefined>(SERVES_TEMPLATES, [context.getHandler(), context.getClass()])) return next.handle();
    return next.handle().pipe(map((answer) => withoutFlowSecrets(answer, this.manifests, /\/(?:runs|vertices)\//.test(path))));
  }
}
