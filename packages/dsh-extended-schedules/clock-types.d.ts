import type { Context } from '@deepseek-ai/cordis';

export interface ScheduleTimedSource {
  readonly id: string;
  /** Cheap cached epoch milliseconds; undefined means no eligible obligation. */
  nextAt(): number | undefined;
  /** Durably claim bounded work and return promptly; never await model completion. */
  runDue(options: { readonly now: number; readonly signal: AbortSignal; readonly maxAdmissions: number }): Promise<void | { readonly progressed: boolean }>;
}
export interface ScheduleTimedSourceRegistration {
  changed(): void;
  /** Remove eligibility, cooperatively abort, then drain in-flight admission. */
  dispose(): Promise<void>;
}
declare module '@deepseek-ai/dsh-schedule' {
  interface ScheduleService {
    /** Host only; available after service initialization, never a Remote method. */
    registerTimedSource(ownerCtx: Context, source: ScheduleTimedSource): ScheduleTimedSourceRegistration;
  }
}
