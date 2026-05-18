// svc/src/assist/tools/registry.ts
import { AssistToolDefinition } from './types';
import { listCategoriesTool, searchComponentsTool, getComponentSchemaTool, listCompatibleOutputsTool, getTemplateInstructionsTool, listConnectorInstancesTool, getCredentialSchemaTool } from './catalog';
import { addNodeTool, addEdgeTool, setFieldValueTool, applyTemplateTool, createConnectorInstanceTool, testCredentialsTool, updateConnectorInstanceTool, deleteConnectorInstanceTool } from './mutation';
import { requestUserInputTool } from './inline-form';
import { listUserVariablesTool } from './secrets';
import { proposeConfigUpdateTool } from '../../component-assist/tools/propose-config-update.tool';
import { suggestProServiceQuoteTool } from './pro-service-quote/suggest-pro-service-quote.tool';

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
  getTemplateInstructionsTool,
  addNodeTool,
  addEdgeTool,
  setFieldValueTool,
  applyTemplateTool,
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
] as ReadonlyArray<AssistToolDefinition<unknown, unknown>>;
