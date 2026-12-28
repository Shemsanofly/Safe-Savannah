import { describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain browser module, served as it is, with no type declarations
import { fillDays, incidentDays } from '../public/js/days.js';

describe('day-by-day figures for the charts', () => {
  it('gives every day in the range, with zeros where nothing was recorded', () => {
    const recorded = [{ day: '2026-12-31', incidents: 3, falseAlerts: 1 }];
    expect(fillDays('2026-12-30', '2027-01-02', recorded, { incidents: 0, falseAlerts: 0 })).toEqual([
      { day: '2026-12-30', incidents: 0, falseAlerts: 0 },
      { day: '2026-12-31', incidents: 3, falseAlerts: 1 },
      { day: '2027-01-01', incidents: 0, falseAlerts: 0 },
      { day: '2027-01-02', incidents: 0, falseAlerts: 0 },
    ]);
  });

  it('Dashboard: counts guest SOS reports together with wildlife incidents, for every day up to today', () => {
    const perDay = [{ day: '2026-12-27', detections: 9, incidents: 2, sos: 1 }];
    expect(incidentDays(perDay, 2, '2026-12-28')).toEqual([
      { day: '2026-12-26', incidents: 0, sos: 0 },
      { day: '2026-12-27', incidents: 3, sos: 1 },
      { day: '2026-12-28', incidents: 0, sos: 0 },
    ]);
  });

  it('Dashboard: keeps a record dated outside the expected days, as when the device clock is wrong', () => {
    const perDay = [
      { day: '2026-12-24', detections: 0, incidents: 1, sos: 0 },
      { day: '2026-12-29', detections: 0, incidents: 0, sos: 2 },
    ];
    const days = incidentDays(perDay, 2, '2026-12-28');
    expect(days.map((d: { day: string }) => d.day)).toEqual(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29']);
    expect(days[0]).toEqual({ day: '2026-12-24', incidents: 1, sos: 0 });
    expect(days[5]).toEqual({ day: '2026-12-29', incidents: 2, sos: 2 });
  });
});
