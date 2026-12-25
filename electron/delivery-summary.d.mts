export type DeliveryKey = '问题' | '原因' | '结果' | '优化' | '解决' | '对比';
export const KINDS: { fix: DeliveryKey[]; optimize: DeliveryKey[] };
export function partOf(line: string): { key: DeliveryKey; text: string } | null;
export function fencedLines(lines: readonly string[]): boolean[];
export function headingAt(lines: readonly string[], skipped?: readonly boolean[]): number;
export function linesOf(reply: string | null | undefined): string[];
export function deliveryTitle(reply: string | null | undefined): string;
