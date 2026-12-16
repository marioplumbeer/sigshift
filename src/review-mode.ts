/** After this many agent denials of one stage, a further deny goes to Mario instead. */
export const MAX_AGENT_DENIALS = 3;

export type Verdict = 'approve' | 'deny' | 'escalate';
export const VERDICTS: readonly Verdict[] = ['approve', 'deny', 'escalate'];

/** What a verdict did: only shown to Mario (advisory), changed the task (applied), or handed it to Mario (escalated). */
export type Effect = 'advisory' | 'applied' | 'escalated';

export interface Ruling {
  effect: Effect;
  verdict: Verdict;
  reason: string;
}

/** How much a board lets reviewer agents decide. */
export interface IReviewMode {
  /** Whether a reviewer's approve or deny takes effect on its own. */
  readonly decides: boolean;
  rule(verdict: Verdict, reasons: string, priorDenials: number): Ruling;
}

const escalated = (reasons: string): Ruling => ({ effect: 'escalated', verdict: 'escalate', reason: reasons });

/** Reviewers only advise; Mario decides every gate. */
class AlwaysHuman implements IReviewMode {
  readonly decides = false;
  rule(verdict: Verdict, reasons: string): Ruling {
    return verdict === 'escalate' ? escalated(reasons) : { effect: 'advisory', verdict, reason: reasons };
  }
}

/** Reviewers decide; Mario is asked when a reviewer escalates or keeps denying the same stage. */
class WhenEscalated implements IReviewMode {
  readonly decides = true;
  rule(verdict: Verdict, reasons: string, priorDenials: number): Ruling {
    if (verdict === 'escalate') return escalated(reasons);
    if (verdict === 'deny' && priorDenials >= MAX_AGENT_DENIALS) {
      return escalated(`Reviewers have already sent this stage back ${MAX_AGENT_DENIALS} times. Latest reviewer note: ${reasons}`);
    }
    return { effect: 'applied', verdict, reason: reasons };
  }
}

export const REVIEW_MODES = { always: new AlwaysHuman(), when_escalated: new WhenEscalated() } as const;
export type ReviewModeName = keyof typeof REVIEW_MODES;
export const REVIEW_MODE_NAMES = Object.keys(REVIEW_MODES) as ReviewModeName[];

export function isReviewMode(name: unknown): name is ReviewModeName {
  return typeof name === 'string' && Object.hasOwn(REVIEW_MODES, name);
}
