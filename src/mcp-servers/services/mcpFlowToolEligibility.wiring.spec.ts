import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Native ESM has no __dirname; derive it from import.meta.url.
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * FLOWIO-TYPES-FU (b): `evaluateEligibility` / `assertCallable` (the MCP
 * tool-eligibility gates — GET /:id/eligible-flows and the INCLUDE-assign 422)
 * and `McpServerToolsetService.resolveToolset` (the tools/list builder) used to
 * run two DIFFERENT schema-derivability checks. The gates would pass a flow
 * whose stamped interface no longer actually derives a Zod schema (a field
 * `type` that fell out of the I/O vocabulary, an ENUM with no values), while
 * the builder's derivability check silently omitted that same flow — so a
 * client saw `eligible: true` / a 200 on assign, then the tool simply never
 * appeared in `tools/list`. The fix made all three consult
 * `evaluateFlowToolEligibility`, one shared predicate in
 * flowInterfaceSchema.util.ts (see the doc comment on `evaluateEligibility`).
 *
 * This file pins that wiring STRUCTURALLY rather than behaviorally. A
 * behavioral-equivalence test (feed the same fixture through all three
 * surfaces, assert identical verdicts) would only fail once a fork's output
 * actually diverges from the shared predicate — exactly the class of gap this
 * bug already slipped through once. Asserting against the SOURCE fails
 * immediately if a call site starts importing a different function, pastes in
 * a locally-forked copy, or drops the shared import for an inline
 * reimplementation, even one that happens to agree with the shared predicate
 * on today's fixtures. `evaluateFlowToolEligibility`'s own derivability logic
 * is covered by flowInterfaceSchema.util.spec.ts — this file only pins the
 * WIRING between it and its three call sites.
 */
describe('MCP flow-tool eligibility — shared predicate wiring (structural)', () => {
  const managementSource = readFileSync(join(__dirname, 'mcpServerManagement.service.ts'), 'utf8');
  const toolsetSource = readFileSync(join(__dirname, 'mcpServerToolset.service.ts'), 'utf8');

  it('mcpServerManagement.service.ts imports evaluateFlowToolEligibility from the shared util (not a local copy)', () => {
    expect(managementSource).toContain("import { evaluateFlowToolEligibility, type FlowToolEligibility } from '../../flows/services/flowInterfaceSchema.util.js';");
  });

  it('mcpServerToolset.service.ts imports the SAME evaluateFlowToolEligibility from the SAME module specifier', () => {
    expect(toolsetSource).toContain("import { evaluateFlowToolEligibility } from '../../flows/services/flowInterfaceSchema.util.js';");
  });

  // Narrow each assertion to the specific method body so an import alone can't
  // satisfy it — the CALL SITE itself must invoke the shared function, not a
  // same-named lookalike defined elsewhere in the file.
  it('evaluateEligibility (the GET /:id/eligible-flows verdict) calls evaluateFlowToolEligibility', () => {
    const start = managementSource.indexOf('private evaluateEligibility(');
    const end = managementSource.indexOf('private async assertCallable(');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = managementSource.slice(start, end);
    expect(body).toContain("evaluateFlowToolEligibility(flow, versionById.get(flow.publishedVersionId ?? ''))");
  });

  it('assertCallable (the INCLUDE-assign 422 gate) calls evaluateFlowToolEligibility', () => {
    const start = managementSource.indexOf('private async assertCallable(');
    const end = managementSource.indexOf('private async getOrgScopedOrThrow(');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = managementSource.slice(start, end);
    expect(body).toContain('evaluateFlowToolEligibility(flow, version)');
  });

  it('resolveToolset (the tools/list builder) calls evaluateFlowToolEligibility', () => {
    const start = toolsetSource.indexOf('async resolveToolset(');
    const end = toolsetSource.indexOf('private assignToolNames(');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = toolsetSource.slice(start, end);
    expect(body).toContain("evaluateFlowToolEligibility(flow, versionById.get(flow.publishedVersionId ?? ''))");
  });
});
