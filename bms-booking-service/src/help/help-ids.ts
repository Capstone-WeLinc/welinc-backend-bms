/** Spec bms/0089: the only ids the first time help may store. The web keeps the same lists in `helpContent.ts`. */
export const HELP_STEP_IDS = [
  'dashboard', 'approvals', 'bookings', 'scheduling', 'job-order', 'availability', 'post-service',
  'sales-report', 'reports', 'my-submissions', 'daily-sales',
] as const;

export const HELP_TIP_IDS = [
  'dashboard', 'approvals', 'bookings', 'scheduling', 'job-order', 'availability', 'post-service',
  'sales-report', 'reports', 'team', 'my-submissions', 'daily-sales',
] as const;

export type HelpChange = { dismissWelcome: true } | { stepDone: string } | { tipSeen: string };

export type HelpProgressView = { welcomeDismissedAt: string | null; stepsDone: string[]; tipsSeen: string[] };
