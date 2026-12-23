export function countdown(due: number, now: number, count: number) {
  const remaining = due - now;
  if (remaining <= 0) {
    return { label: count === 1 ? "Resume pending" : `${count} waiting`, updateIn: null };
  }

  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  const parts = [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`];
  const duration = parts.filter(Boolean).join(" ");
  return {
    label: count === 1 ? `Resume in ${duration}` : `${count} waiting · ${duration}`,
    updateIn: remaining - (minutes - 1) * 60_000,
  };
}
