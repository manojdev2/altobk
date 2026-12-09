// Extra charging time is priced like the booking itself: the station's price
// per hour for the minutes added, plus the station's tax.
//
// Costs are whole currency units, because released app versions read them as
// integers.

export const EXTEND_OPTION_MINS = [10, 20, 30, 50];
export const MAX_EXTEND_MINS = 120;

export const extensionCost = (station, mins) => {
  const perHour = Number(station?.pricePerHourValue) || 0;
  const taxPercent = Number(station?.taxPercent) || 0;
  return Math.round(((perHour * mins) / 60) * (1 + taxPercent / 100));
};

export const extensionOptions = (station) =>
  EXTEND_OPTION_MINS.map((mins) => ({ label: `Extend For ${mins} Min`, mins, cost: extensionCost(station, mins) }));
