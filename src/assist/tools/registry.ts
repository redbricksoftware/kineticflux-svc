// svc/src/assist/tools/registry.ts
import { AssistToolDefinition } from './types.js';
import { listCategoriesTool, searchComponentsTool, getComponentSchemaTool, listCompatibleOutputsTool, getVertexHandlesTool, getTemplateInstructionsTool, listConnectorInstancesTool, getCredentialSchemaTool } from './catalog/index.js';
import {
  addNodeTool,
  addEdgeTool,
  removeNodeTool,
  removeEdgeTool,
  setFieldValueTool,
  setErrorPolicyTool,
  applyTemplateTool,
  generateFlowTool,
  createConnectorInstanceTool,
  testCredentialsTool,
  updateConnectorInstanceTool,
  deleteConnectorInstanceTool,
  publishFlowTool,
} from './mutation/index.js';
import { requestUserInputTool } from './inline-form/index.js';
import { listUserVariablesTool } from './secrets/index.js';
import { proposeConfigUpdateTool } from '../../component-assist/tools/propose-config-update.tool.js';
import { suggestProServiceQuoteTool } from './pro-service-quote/suggest-pro-service-quote.tool.js';
import { runFlowTool, getRunErrorTool, getRunStatusTool, listRunsTool, getVertexOutputTool, rerunRunTool, cancelRunTool, waitForRunTool, checkFlowReadinessTool } from './run/index.js';
import { proposeFlowFixTool, beginAutonomousFixTool } from './fix/index.js';
import { listTriggersTool, addTriggerTool } from './trigger/index.js';
import { listFlowsTool, listRunsAcrossFlowsTool, runFlowByIdTool, publishFlowByIdTool, startFlowBuildTool } from './org/index.js';

/**
 * Single source of truth for Assist tools. Tasks 13-16 + 34 populate the
 * array. The MCP server (Phase 2) will filter by `mcpReadOnly === true`.
 *
 * The export is `readonly` so the dispatcher cannot mutate it.
 */
export const ASSIST_TOOLS: ReadonlyArray<AssistToolDefinition<unknown, unknown>> = [
  listCategoriesTool,
  searchComponentsTool,
  getComponentSchemaTool,
  listCompatibleOutputsTool,
  getVertexHandlesTool,
  getTemplateInstructionsTool,
  addNodeTool,
  addEdgeTool,
  removeNodeTool,
  removeEdgeTool,
  setFieldValueTool,
  setErrorPolicyTool,
  applyTemplateTool,
  generateFlowTool,
  requestUserInputTool,
  listUserVariablesTool,
  proposeConfigUpdateTool,
  suggestProServiceQuoteTool,
  listConnectorInstancesTool,
  createConnectorInstanceTool,
  getCredentialSchemaTool,
  testCredentialsTool,
  updateConnectorInstanceTool,
  deleteConnectorInstanceTool,
  runFlowTool,
  getRunErrorTool,
  getRunStatusTool,
  listRunsTool,
  getVertexOutputTool,
  rerunRunTool,
  cancelRunTool,
  waitForRunTool,
  checkFlowReadinessTool,
  proposeFlowFixTool,
  beginAutonomousFixTool,
  publishFlowTool,
  listTriggersTool,
  addTriggerTool,
  listFlowsTool,
  listRunsAcrossFlowsTool,
  runFlowByIdTool,
  publishFlowByIdTool,
  startFlowBuildTool,
] as ReadonlyArray<AssistToolDefinition<unknown, unknown>>;

/** Those that this installation has. Asked at each use, as the settings are read after this file. */
export const offeredAssistTools = (): ReadonlyArray<AssistToolDefinition<unknown, unknown>> => ASSIST_TOOLS.filter((tool) => tool.isOffered?.() ?? true);
