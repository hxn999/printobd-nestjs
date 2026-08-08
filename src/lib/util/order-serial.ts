/**
 * Order serial numbers: "DD-XXX", where DD is the day of the month and XXX is a
 * counter that starts at 100 and resets every day, per printer.
 *
 * The day boundary is deliberately *local*, not UTC. Servers and containers here
 * run UTC, so a UTC day would roll the counter over at 6 AM Bangladesh time and
 * stamp late-evening orders with yesterday's date. Everything below derives the
 * calendar day in ORDER_SERIAL_TIMEZONE instead.
 */

/** First serial of any printer's day. */
export const FIRST_SERIAL_SEQ = 100;

export const ORDER_SERIAL_TIMEZONE =
  process.env.ORDER_SERIAL_TIMEZONE ?? 'Asia/Dhaka';

export interface SerialDayParts {
  /**
   * Midnight UTC on the local calendar day. Postgres `DATE` columns carry no
   * zone, so this is what identifies the day in the counter table and on the
   * order row.
   */
  dateOnly: Date;
  /** Zero-padded day of month, the "08" in "08-100". */
  day: string;
}

/**
 * Split an instant into the calendar day it belongs to locally.
 *
 * `en-CA` formats as YYYY-MM-DD, which is the one locale that gives ISO order
 * for free — cheaper and less fragile than reassembling parts by hand.
 */
export function serialDayParts(now: Date = new Date()): SerialDayParts {
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: ORDER_SERIAL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  return {
    dateOnly: new Date(`${ymd}T00:00:00.000Z`),
    day: ymd.slice(8, 10),
  };
}

/**
 * Render a serial. `seq` is already >= 100, so there is no padding to do — and a
 * printer that passes 999 in one day simply grows to "12-1000" rather than
 * wrapping into a number someone else already holds. Do not assume a fixed width
 * when displaying these.
 */
export function formatSerial(day: string, seq: number): string {
  return `${day}-${seq}`;
}
