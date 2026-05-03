import type { BlankedFieldDTO, FlowNode } from '@integrationbuilder/shared-dto';

function isPasswordField(cfg: unknown): boolean {
  return (
    !!cfg &&
    typeof cfg === 'object' &&
    (cfg as { password?: boolean }).password === true
  );
}

/**
 * Returns a deep-enough copy of `nodes` with credential values blanked.
 *
 * Always-blank rule (defense-in-depth): every field where `password === true`.
 * Opt-in rule: fields named in `blankedFields` (silent no-op on miss).
 *
 * Pure / non-mutating on the input.
 */
export function applyBlanking(
  nodes: FlowNode[],
  blankedFields: BlankedFieldDTO[],
): FlowNode[] {
  const blankSet = new Set(
    blankedFields.map((bf) => `${bf.nodeId} ${bf.fieldName}`),
  );
  return nodes.map((node) => {
    const data = (
      node as unknown as {
        data?: { node?: { template?: Record<string, unknown> } };
      }
    ).data;
    const template = data?.node?.template;
    if (!template || typeof template !== 'object') return node;
    const newTemplate: Record<string, unknown> = {};
    for (const [fname, fcfg] of Object.entries(template)) {
      if (fcfg && typeof fcfg === 'object') {
        const cfgCopy: Record<string, unknown> = {
          ...(fcfg as Record<string, unknown>),
        };
        if (isPasswordField(cfgCopy) || blankSet.has(`${node.id} ${fname}`)) {
          cfgCopy.value = '';
        }
        newTemplate[fname] = cfgCopy;
      } else {
        newTemplate[fname] = fcfg;
      }
    }
    return {
      ...node,
      data: {
        ...(data ?? {}),
        node: {
          ...(data?.node ?? {}),
          template: newTemplate,
        },
      },
    };
  });
}
