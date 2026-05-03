// This file is loaded by the spawned runner worker via --import, BEFORE
// the worker starts pulling jobs. It registers an "echo" component into
// the runner's defaultRegistry so jobs referencing componentType:'echo'
// can execute. Production worker images would register components via
// a connector-loading mechanism that's out of scope for the MVP.
import { z } from 'zod';
import {
  Component,
  defaultRegistry,
  type RunContext,
} from '@integrationbuilder/runner';

class EchoComponent extends Component<{ value: string }, { value: string }> {
  static displayName = 'Echo';
  static description = 'Pass-through';
  static category = 'utility';
  static icon = 'arrow-right';
  static inputs = [{ name: 'value', type: 'string' as const }];
  static outputs = [{ name: 'value', type: 'string' as const }];
  static inputSchema = z.object({ value: z.string() });
  static outputSchema = z.object({ value: z.string() });
  async build(ctx: RunContext<{ value: string }>): Promise<{ value: string }> {
    return { value: ctx.inputs.value };
  }
}

if (!defaultRegistry.has('echo')) {
  defaultRegistry.register('echo', EchoComponent);
}
