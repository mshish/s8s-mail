export type WebmailFix = { file: string; edits: string[][] };
export const FIXES: WebmailFix[];
export const fixesId: string;
export function applyFixes(
  files: Record<string, Uint8Array>,
  fixes?: WebmailFix[],
): Record<string, Uint8Array>;
