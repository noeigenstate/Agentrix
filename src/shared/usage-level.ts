// How far a used share has come, as every usage bar colours it: green below half, yellow from 50%, red from 80%.
// Give it the figure that stands beside the bar (rounded where that is), so the two never disagree.
export type UsageLevel = 'low' | 'mid' | 'high';

export const usageLevel = (shown: number): UsageLevel => shown >= 80 ? 'high' : shown >= 50 ? 'mid' : 'low';
