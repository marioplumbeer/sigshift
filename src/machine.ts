// The task state machine. Pure functions, no I/O.
//
// A task sits in one stage. Gated stages also carry a gate status:
//   working            Claude is doing the stage's work
//   awaiting_approval  Claude finished and asked for approval
//   changes_requested  Mario sent the stage back with a note
// Only Mario (or Auto-run) moves a task out of awaiting_approval.

export const STAGES = [
  'backlog',
  'design',
  'build',
  'evals',
  'review',
  'deploy',
  'postdeploy',
  'done',
] as const;
export type Stage = (typeof STAGES)[number];

export const GATED: readonly Stage[] = ['design', 'build', 'evals', 'review', 'postdeploy'];

export const GATES = ['working', 'awaiting_approval', 'changes_requested'] as const;
export type Gate = (typeof GATES)[number];

export type Actor = 'you' | 'claude' | 'auto' | 'agent' | 'system';

/** Default column names. The board can override them; see Kanban.labels. */
export const LABELS: Record<Stage, string> = {
  backlog: 'Backlog',
  design: 'Design',
  build: 'Build',
  evals: 'Evals',
  review: 'Review',
  deploy: 'Deploy',
  postdeploy: 'Post-deploy',
  done: 'Done',
};

export function isStage(value: unknown): value is Stage {
  return typeof value === 'string' && (STAGES as readonly string[]).includes(value);
}

export function isGated(stage: Stage): boolean {
  return GATED.includes(stage);
}

/** Column order, left to right. Backlog stays first and Done last; the middle can be reordered. */
export type Order = readonly Stage[];

export function isValidOrder(value: unknown): value is Stage[] {
  return (
    Array.isArray(value) &&
    value.length === STAGES.length &&
    new Set(value).size === STAGES.length &&
    value.every(isStage) &&
    value[0] === 'backlog' &&
    value[value.length - 1] === 'done'
  );
}

export function stageIndex(stage: Stage, order: Order = STAGES): number {
  return order.indexOf(stage);
}

export function nextStage(stage: Stage, order: Order = STAGES): Stage | null {
  return order[stageIndex(stage, order) + 1] ?? null;
}

/**
 * Where a task goes when Mario sends it back from `stage`: Design stays in Design.
 * Any other stage goes back to Build when Build comes earlier; otherwise it stays put.
 */
export function sendBackTarget(stage: Stage, order: Order = STAGES): Stage {
  if (stage === 'design') return 'design';
  return stageIndex('build', order) < stageIndex(stage, order) ? 'build' : stage;
}

/**
 * Gate marks after Mario moves a task from `from` to `to`.
 * Forward: every gated stage passed over becomes a "you" mark.
 * Backward: marks for `to` and everything after it are cleared.
 * Returns the stages to mark and the stages to clear.
 */
export function marksForMove(from: Stage, to: Stage, order: Order = STAGES): { mark: Stage[]; clear: Stage[] } {
  const a = stageIndex(from, order);
  const b = stageIndex(to, order);
  const at = (g: Stage) => stageIndex(g, order);
  if (b > a) {
    return { mark: GATED.filter((g) => at(g) >= a && at(g) < b), clear: [] };
  }
  return { mark: [], clear: GATED.filter((g) => at(g) >= b) };
}

export type Turn = 'you' | 'claude' | 'none';

/** Who has to act next. Backlog and Done need nobody. */
export function turn(stage: Stage, gate: Gate): Turn {
  if (stage === 'backlog' || stage === 'done') return 'none';
  return isGated(stage) && gate === 'awaiting_approval' ? 'you' : 'claude';
}

export interface ActionInput {
  stage: Stage;
  gate: Gate;
  auto_run: boolean;
  feedback: string;
}

/** The one instruction Claude should follow next. Returned by every task read. */
export function nextAction(t: ActionInput, labels: Record<Stage, string> = LABELS, order: Order = STAGES): string {
  const label = labels[t.stage];
  const auto = t.auto_run ? ' Auto-run is on, so approvals pass by themselves.' : '';
  if (t.stage === 'backlog') {
    return `Not started. Call claim_task to take it; that moves it to ${labels[order[1]!]}.`;
  }
  if (t.stage === 'done') {
    return 'Done. Nothing left to do.';
  }
  if (t.stage === 'deploy') {
    return `Do the ${label} work, log progress, then call advance_stage to move to ${labels[nextStage(t.stage, order)!]}.${auto}`;
  }
  switch (t.gate) {
    case 'awaiting_approval':
      return `Waiting for Mario to approve ${label}. Call wait_for_approval, or stop and read this task again when resumed.`;
    case 'changes_requested':
      return `Mario sent ${label} back. Fix what he asked: "${t.feedback}". Then call request_approval.${auto}`;
    default:
      return `Do the ${label} work, log progress, then call request_approval.${auto}`;
  }
}
