export type RecurrenceCadence = "weekly" | "monthly" | "quarterly" | "semiannual" | "annual";
export const recurrenceCadences: Readonly<Record<RecurrenceCadence, string>>;
export function validRecurrenceDate(date: unknown): date is string;
export function addDays(date: string, days: number): string;
export function recurrenceDate(anchor: string, cadence: RecurrenceCadence, occurrence: number): string;
export function recurrenceDates(anchor: string, cadence: RecurrenceCadence, from: string, through: string): string[];
export function suggestRecurrenceCadence(dates: string[]): RecurrenceCadence | null;
