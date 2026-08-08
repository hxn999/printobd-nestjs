import { FIRST_SERIAL_SEQ, formatSerial, serialDayParts } from './order-serial';

describe('serialDayParts', () => {
  /**
   * The case a UTC implementation gets wrong. 19:30 UTC on the 8th is 01:30 on
   * the 9th in Dhaka, so an order taken that evening belongs to the 9th's
   * counter — not to a day that, locally, ended ninety minutes ago.
   */
  it('uses the local calendar day, not the UTC one', () => {
    const { day, dateOnly } = serialDayParts(new Date('2026-08-08T19:30:00Z'));

    expect(day).toBe('09');
    expect(dateOnly.toISOString()).toBe('2026-08-09T00:00:00.000Z');
  });

  it('keeps an early-morning local instant on its own day', () => {
    // 20:30 UTC on the 8th is 02:30 on the 9th; 02:00 UTC on the 8th is 08:00
    // on the 8th. Both sit inside the local day, not either side of midnight.
    const { day } = serialDayParts(new Date('2026-08-08T02:00:00Z'));

    expect(day).toBe('08');
  });

  it('zero-pads single-digit days', () => {
    expect(serialDayParts(new Date('2026-08-01T06:00:00Z')).day).toBe('01');
  });

  it('rolls the month over at local, not UTC, midnight', () => {
    // 18:05 UTC on 31 Aug is 00:05 on 1 Sep in Dhaka.
    const { day, dateOnly } = serialDayParts(new Date('2026-08-31T18:05:00Z'));

    expect(day).toBe('01');
    expect(dateOnly.toISOString()).toBe('2026-09-01T00:00:00.000Z');
  });
});

describe('formatSerial', () => {
  it('renders the first serial of a day as DD-100', () => {
    expect(formatSerial('08', FIRST_SERIAL_SEQ)).toBe('08-100');
  });

  it('renders subsequent serials in order', () => {
    expect(formatSerial('08', 101)).toBe('08-101');
    expect(formatSerial('12', 104)).toBe('12-104');
  });

  it('grows to four digits past 999 rather than wrapping', () => {
    // A wrap would reissue a number the counter already holds; a wider serial
    // only breaks fixed-width display, which is the cheaper failure.
    expect(formatSerial('12', 1000)).toBe('12-1000');
  });
});
