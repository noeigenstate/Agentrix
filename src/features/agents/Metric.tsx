// How a count and the time a window starts over are written, shared by the activity view and the Agent tab so neither imports the other.

export const exactCount = (value: number) => value.toLocaleString('en-US');

// When a window starts over: the time today, else the date and time.
export function resetTime(at: number) {
  const date = new Date(at), today = new Date().toDateString() === date.toDateString();
  return date.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}
