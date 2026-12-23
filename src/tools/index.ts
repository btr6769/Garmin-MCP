// Trimmed tool set: recovery, sleep, cardiovascular, activity and training-load data only.
// Read-only. Location, profile, body-composition, nutrition and cycle data are never returned.
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod';

import { GarminApi } from '../garmin/api.js';
import type { GarminClient, Query } from '../garmin/client.js';
import { resolveDate, resolveRange, today, type DateRangeInput } from '../garmin/dates.js';
import { errorResult, jsonResult } from './result.js';

export const SERVER_NAME = 'garmin-connect';
export const SERVER_VERSION = '0.2.0-trimmed';

export interface ToolOptions {
  /** Kept for the stdio entry point; no file tools are registered. */
  localFileAccess?: boolean;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const STALE_HOURS = 3;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function pick(value: unknown, keys: readonly string[]): Obj | null {
  if (!isObj(value)) return null;
  const out: Obj = {};
  for (const k of keys) if (value[k] !== undefined && value[k] !== null) out[k] = value[k];
  return out;
}

/** Second line of defence for endpoints whose shape is passed through. */
const BLOCKED = /profile|ownerid|userid|username|displayname|fullname|latitude|longitude|polyline|location|weight(?!ed)|bodyfat|spo2|menstr|pregnan|consumed|netkilocal|remainingkilocal|hydration/i;
export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (!isObj(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => k === 'weeklyAvg' || !BLOCKED.test(k))
      .map(([k, v]) => [k, scrub(v)]),
  );
}

const SUMMARY_FIELDS = [
  'calendarDate', 'lastSyncTimestampGMT', 'totalSteps', 'activeKilocalories', 'moderateIntensityMinutes',
  'vigorousIntensityMinutes', 'restingHeartRate', 'lastSevenDaysAvgRestingHeartRate', 'minHeartRate', 'maxHeartRate',
  'averageStressLevel', 'maxStressLevel', 'stressQualifier', 'restStressDuration', 'lowStressDuration',
  'mediumStressDuration', 'highStressDuration', 'bodyBatteryChargedValue', 'bodyBatteryDrainedValue',
  'bodyBatteryHighestValue', 'bodyBatteryLowestValue', 'bodyBatteryMostRecentValue', 'bodyBatteryDuringSleep',
  'bodyBatteryAtWakeTime',
] as const;

const SLEEP_FIELDS = [
  'calendarDate', 'sleepTimeSeconds', 'napTimeSeconds', 'deepSleepSeconds', 'lightSleepSeconds', 'remSleepSeconds',
  'awakeSleepSeconds', 'awakeCount', 'sleepStartTimestampLocal', 'sleepEndTimestampLocal', 'avgSleepStress',
  'averageRespirationValue', 'avgHeartRate', 'sleepScoreFeedback', 'sleepScoreInsight', 'sleepScores',
] as const;

const ACTIVITY_FIELDS = [
  'startTimeLocal', 'distance', 'duration', 'movingDuration', 'elapsedDuration', 'elevationGain', 'averageSpeed',
  'averageHR', 'maxHR', 'averageRunningCadenceInStepsPerMinute', 'avgPower', 'aerobicTrainingEffect',
  'anaerobicTrainingEffect', 'trainingEffectLabel', 'activityTrainingLoad', 'vO2MaxValue', 'calories',
  'hrTimeInZone_1', 'hrTimeInZone_2', 'hrTimeInZone_3', 'hrTimeInZone_4', 'hrTimeInZone_5',
  'moderateIntensityMinutes', 'vigorousIntensityMinutes', 'totalSets', 'totalReps', 'differenceBodyBattery',
] as const;

function typeKey(a: Obj): unknown {
  const t = a.activityType ?? a.activityTypeDTO;
  return isObj(t) ? t.typeKey : t;
}

function compactActivity(a: unknown): Obj | null {
  if (!isObj(a)) return null;
  const summary = isObj(a.summaryDTO) ? a.summaryDTO : a;
  return { activityId: a.activityId, activityType: typeKey(a), ...pick(summary, ACTIVITY_FIELDS) };
}

export type Status = 'recorded' | 'missing' | 'error';
export interface Metric {
  status: Status;
  data?: unknown;
  error?: string;
}

const num = (v: unknown): v is number => typeof v === 'number' && v >= 0;

async function metric(fetch: () => Promise<unknown>, has: (d: any) => boolean, shape: (d: any) => unknown): Promise<Metric> {
  try {
    const raw = await fetch();
    if (raw === null || raw === undefined || !has(raw)) return { status: 'missing' };
    return { status: 'recorded', data: shape(raw) };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error) };
  }
}

const nonEmpty = (d: unknown): boolean => (Array.isArray(d) ? d.length > 0 : isObj(d) && Object.keys(d).length > 0);

export function syncState(lastSyncGmt: unknown, now: Date, timeZone: string) {
  if (typeof lastSyncGmt !== 'string') {
    return { freshness: 'unknown' as const, last_sync_utc: null, warning: 'No sync time available. Treat today\'s data as possibly incomplete.' };
  }
  const iso = lastSyncGmt.replace(' ', 'T');
  const at = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`);
  if (Number.isNaN(at.getTime())) return { freshness: 'unknown' as const, last_sync_utc: lastSyncGmt, warning: 'Unreadable sync time.' };
  const hours = Math.round(((now.getTime() - at.getTime()) / 3_600_000) * 10) / 10;
  const stale = hours > STALE_HOURS;
  return {
    freshness: stale ? ('stale' as const) : ('fresh' as const),
    last_sync_utc: at.toISOString(),
    last_sync_local: at.toLocaleString('en-AU', { timeZone }),
    hours_since_sync: hours,
    warning: stale ? `Last watch sync was ${hours} h ago. Values after that time are not included.` : undefined,
  };
}

const dateField = z.string().optional().describe('YYYY-MM-DD, "today", "yesterday" or "-3d". Defaults to today.');
const rangeFields = {
  start_date: z.string().optional().describe('Inclusive start date.'),
  end_date: z.string().optional().describe('Inclusive end date. Defaults to today.'),
  days: z.number().int().min(1).max(365).optional().describe('Days ending at end_date when start_date is omitted. Default 7.'),
};
const activityIdField = z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).describe('Activity ID from search_activities.');

export function createGarminServer(client: GarminClient, _options: ToolOptions = {}): McpServer {
  const api = new GarminApi(client);
  const tz = client.config.timeZone;
  const date = (input?: string) => resolveDate(input, tz);
  const range = (input: DateRangeInput) => resolveRange(input, tz, 7);

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions: [
        "Read-only Garmin data through Garmin's official Personal API.",
        `Dates are local calendar dates in ${tz}.`,
        'Every result reports sync freshness. "missing" means Garmin returned no value: never estimate it or treat it as zero.',
        'If freshness is stale or unknown, say so before using today\'s values. Negative stress values mean no measurement.',
        'Training Readiness and overall training load status are not available from this API.',
      ].join(' '),
    },
  );

  async function sync() {
    try {
      const s = (await api.dailySummary(today(tz))) as Obj | null;
      return syncState(s?.lastSyncTimestampGMT, new Date(), tz);
    } catch {
      return syncState(undefined, new Date(), tz);
    }
  }

  function tool<S extends z.ZodObject>(name: string, title: string, description: string, input: S, handler: (a: z.infer<S>) => Promise<Obj>) {
    server.registerTool(
      name,
      { title, description, inputSchema: input, annotations: { title, ...READ_ONLY } },
      (async (args: z.infer<S>): Promise<CallToolResult> => {
        try {
          const [result, state] = await Promise.all([handler(args), sync()]);
          return jsonResult({ fetched_at_utc: new Date().toISOString(), sync: state, ...result });
        } catch (error) {
          return errorResult(error);
        }
      }) as never,
    );
  }

  const summaryMetric = (d: string) =>
    metric(() => api.dailySummary(d), (s) => num(s.restingHeartRate) || num(s.totalSteps), (s) => pick(s, SUMMARY_FIELDS));
  // The official API returns the night as a flat object; a dailySleepDTO wrapper is also accepted.
  const sleepMetric = (d: string) =>
    metric(async () => { const s: any = await api.dailySleep(d); return s?.dailySleepDTO ?? s; }, (s) => (s.sleepTimeSeconds ?? 0) > 0, (s) => pick(s, SLEEP_FIELDS));
  const hrvMetric = (d: string) =>
    metric(() => api.hrv(d), (h) => num(h.hrvSummary?.lastNightAvg), (h) => scrub(h.hrvSummary));

  tool('get_daily_overview', 'Daily recovery overview', 'Sleep, HRV, resting heart rate, stress, Body Battery and activities for one date, each labelled recorded, missing or error.', z.object({ date: dateField }), async (a) => {
    const d = date(a.date);
    const [summary, sleep, hrv, activities] = await Promise.all([
      summaryMetric(d),
      sleepMetric(d),
      hrvMetric(d),
      metric(() => api.searchActivities({ start: 0, limit: 20, startDate: d, endDate: d }), nonEmpty, (list) => list.map(compactActivity)),
    ]);
    return { date: d, daily_summary: summary, sleep, hrv, activities };
  });

  tool('get_sleep', 'Sleep (one night)', 'Sleep duration, stages and score for the night ending on this date.', z.object({ date: dateField }), async (a) => ({ date: date(a.date), sleep: await sleepMetric(date(a.date)) }));

  tool('get_hrv', 'HRV (one night)', 'Overnight HRV, weekly average, baseline and status.', z.object({ date: dateField }), async (a) => ({ date: date(a.date), hrv: await hrvMetric(date(a.date)) }));

  const rangeTool = (name: string, title: string, description: string, fetch: (start: string, end: string) => Promise<unknown>) =>
    tool(name, title, `${description} Dates absent from the result are missing.`, z.object(rangeFields), async (a) => {
      const r = range(a);
      return { ...r, result: await metric(() => fetch(r.start, r.end), nonEmpty, scrub) };
    });

  tool('get_daily_summaries', 'Daily summaries (range)', 'Resting heart rate, stress, Body Battery and movement per day, for baselines.', z.object(rangeFields), async (a) => {
    const r = range(a);
    return {
      ...r,
      result: await metric(() => api.dailySummaries(r.start, r.end), nonEmpty, (rows) =>
        (Array.isArray(rows) ? rows : [rows]).map((row: any) => scrub(row)),
      ),
    };
  });
  rangeTool('get_sleep_summaries', 'Sleep summaries (range)', 'Nightly sleep for trends and consistency.', (s, e) => api.sleepSummaries(s, e));
  rangeTool('get_hrv_summaries', 'HRV summaries (range)', 'Daily HRV status and baseline.', (s, e) => api.hrvSummaries(s, e));
  rangeTool('get_stress', 'Stress (range)', 'Daily average and maximum stress.', (s, e) => api.dailyStress(s, e));
  rangeTool('get_body_battery', 'Body Battery (range)', 'Body Battery charged, drained and values per day.', (s, e) => api.bodyBattery(s, e));

  tool('get_heart_rate', 'Heart rate (one day)', 'Resting, minimum and maximum heart rate for one date.', z.object({ date: dateField }), async (a) => {
    const d = date(a.date);
    return {
      date: d,
      heart_rate: await metric(() => api.dailyHeartRate(d), (h) => num(h.restingHeartRate) || num(h.maxHeartRate), (h) =>
        pick(h, ['calendarDate', 'restingHeartRate', 'minHeartRate', 'maxHeartRate', 'lastSevenDaysAvgRestingHeartRate'])),
    };
  });

  tool('get_heart_rate_zones', 'Heart rate zones', 'Configured zones and maximum heart rate.', z.object({}), async () => ({
    zones: await metric(() => api.heartRateZones(false), nonEmpty, scrub),
  }));

  tool(
    'search_activities',
    'Search activities',
    'Completed activities with heart rate and per-activity training load. No location data.',
    z.object({
      start_date: z.string().optional(),
      end_date: z.string().optional(),
      start: z.number().int().min(0).optional().describe('Offset for pagination.'),
      limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
      activity_type: z.string().optional().describe('e.g. running, strength_training.'),
    }),
    async (a) => {
      const query: Query = {
        start: a.start ?? 0,
        limit: a.limit ?? 20,
        startDate: a.start_date ? date(a.start_date) : undefined,
        endDate: a.end_date ? date(a.end_date) : undefined,
        activityType: a.activity_type,
      };
      return { activities: await metric(() => api.searchActivities(query), nonEmpty, (list) => list.map(compactActivity)) };
    },
  );

  tool('get_activity', 'Activity details', 'Summary metrics for one activity, including training load. No location data.', z.object({ activity_id: activityIdField }), async (a) => ({
    activity: await metric(() => api.activity(a.activity_id), isObj, compactActivity),
  }));

  return server;
}
