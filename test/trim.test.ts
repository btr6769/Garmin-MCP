import { describe, expect, it } from 'vitest';

import { scrub, syncState } from '../src/tools/index.js';

const NOW = new Date('2026-12-22T19:00:00Z'); // 6 am 23 December in Melbourne

describe('freshness', () => {
  it('flags an old sync as stale', () => {
    expect(syncState('2026-12-22T10:00:00.0', NOW, 'Australia/Melbourne').freshness).toBe('stale');
  });
  it('accepts a recent sync', () => {
    expect(syncState('2026-12-22T18:30:00.0', NOW, 'Australia/Melbourne').freshness).toBe('fresh');
  });
  it('does not guess when there is no sync time', () => {
    expect(syncState(undefined, NOW, 'Australia/Melbourne').freshness).toBe('unknown');
  });
});

describe('scrub', () => {
  it('removes identity, location and body data but keeps recovery fields', () => {
    const out = scrub([{ userProfilePk: 1, startLatitude: 2, locationName: 'x', weight: 3, weeklyAvg: 60, restingHeartRate: 50 }]);
    expect(out).toEqual([{ weeklyAvg: 60, restingHeartRate: 50 }]);
  });
});
