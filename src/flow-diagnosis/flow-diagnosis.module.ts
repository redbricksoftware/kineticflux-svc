import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowDiagnosis, FlowRun } from '@kineticflux/shared-dto';

// AUTODIAG task 2: scaffold only — eligibility trigger (task 3), diagnosis job
// (task 4), and REST endpoints (task 5) land in follow-up tasks. Dual
// TypeOrmModule.forFeature registration (default + 'read') mirrors
// FlowTodosModule (src/flow-todos/flow-todos.module.ts) — every feature
// module needs both connections registered even before it has any providers
// that inject the 'read' repo, or a later service add silently fails at
// runtime injection.
const ENTITIES = [FlowDiagnosis, Flow, FlowRun];

@Module({
  imports: [TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [],
})
export class FlowDiagnosisModule {}
