// Days as "YYYY-MM-DD". Computed in UTC, so that no time zone shifts the day.

export const isoToMs = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
export const msToIso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
