import type { FlowTodoItem } from '@kineticflux/shared-dto';

/**
 * Open items first (manual sortOrder asc, createdAt as tiebreak), completed
 * items last, most recently completed first (natural "Completed" group order).
 */
export function sortFlowTodoItems(items: FlowTodoItem[]): FlowTodoItem[] {
  const open = items.filter((i) => i.completedAt === null).sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.getTime() - b.createdAt.getTime());
  const done = items.filter((i): i is FlowTodoItem & { completedAt: Date } => i.completedAt !== null).sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime());
  return [...open, ...done];
}
