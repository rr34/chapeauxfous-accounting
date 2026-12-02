export const recurrenceCadences = Object.freeze({
  weekly: "Weekly", monthly: "Monthly", quarterly: "Quarterly", semiannual: "Semiannual", annual: "Annual",
});

const monthsPerCadence = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };
const dayInMilliseconds = 86_400_000;
const dayStamp = (date) => Date.parse(`${date}T00:00:00Z`);
const dateString = (date) => date.toISOString().slice(0, 10);

export function validRecurrenceDate(date) {
  return typeof date === "string" && /^[1-9]\d{3}-\d\d-\d\d$/u.test(date)
    && Number.isFinite(dayStamp(date)) && dateString(new Date(dayStamp(date))) === date;
}

export function addDays(date, days) {
  return dateString(new Date(dayStamp(date) + days * dayInMilliseconds));
}

export function recurrenceDate(anchor, cadence, occurrence) {
  if (cadence === "weekly") return addDays(anchor, occurrence * 7);
  const [year, month, day] = anchor.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + monthsPerCadence[cadence] * occurrence, 1));
  const daysInMonth = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, daysInMonth));
  return dateString(target);
}

export function recurrenceDates(anchor, cadence, from, through) {
  if (from > through || anchor > through) return [];
  const [year, month] = from.split("-").map(Number);
  const [anchorYear, anchorMonth] = anchor.split("-").map(Number);
  const distance = cadence === "weekly"
    ? (dayStamp(from) - dayStamp(anchor)) / (7 * dayInMilliseconds)
    : ((year - anchorYear) * 12 + month - anchorMonth) / monthsPerCadence[cadence];
  const dates = [];
  for (let occurrence = Math.max(0, Math.floor(distance)); ; occurrence += 1) {
    const date = recurrenceDate(anchor, cadence, occurrence);
    if (date > through) break;
    if (date >= from) dates.push(date);
  }
  return dates;
}

export function suggestRecurrenceCadence(dates) {
  const distinct = [...new Set(dates)].sort();
  if (distinct.length < 2) return null;
  const tolerances = { weekly: 2, monthly: 5, quarterly: 8, semiannual: 10, annual: 14 };
  const options = Object.keys(recurrenceCadences).map((cadence) => {
    let hits = 0;
    let distance = 0;
    for (let index = 1; index < distinct.length; index += 1) {
      const expected = recurrenceDate(distinct[index - 1], cadence, 1);
      const difference = Math.abs(dayStamp(expected) - dayStamp(distinct[index])) / dayInMilliseconds;
      if (difference <= tolerances[cadence]) { hits += 1; distance += difference; }
    }
    return { cadence, hits, distance };
  }).sort((left, right) => right.hits - left.hits || left.distance - right.distance);
  return options[0].hits * 2 >= distinct.length - 1 && options[0].hits > 0 ? options[0].cadence : null;
}
