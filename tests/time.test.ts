/**
 * The merged time router (/time): raw world time, the Foundry v13+ built-in
 * calendar, the no-calendar fallback, and the third-party calendar providers.
 */
import {
  makeSocket,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => ({
  ModuleLogger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const SPM = 60, MPH = 60, HPD = 24, DPY = 365;
const SPD = SPM * MPH * HPD; // 86400

const MONTHS = [
  { name: 'January', ordinal: 1, days: 31 },
  { name: 'February', ordinal: 2, days: 28, leapDays: 29 },
  { name: 'March', ordinal: 3, days: 31 },
  { name: 'April', ordinal: 4, days: 30 },
  { name: 'May', ordinal: 5, days: 31 },
  { name: 'June', ordinal: 6, days: 30 },
  { name: 'July', ordinal: 7, days: 31 },
  { name: 'August', ordinal: 8, days: 31 },
  { name: 'September', ordinal: 9, days: 30 },
  { name: 'October', ordinal: 10, days: 31 },
  { name: 'November', ordinal: 11, days: 30 },
  { name: 'December', ordinal: 12, days: 31 },
];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n, i) => ({ name: n, ordinal: i + 1 }));
const SEASONS = [
  { name: 'Spring', monthStart: 3, monthEnd: 5 },
  { name: 'Summer', monthStart: 6, monthEnd: 8 },
  { name: 'Fall', monthStart: 9, monthEnd: 11 },
  { name: 'Winter', monthStart: 12, monthEnd: 2 },
];

function makeCalendar() {
  return {
    name: 'Test Gregorian',
    days: { values: WEEKDAYS, daysPerYear: DPY, hoursPerDay: HPD, minutesPerHour: MPH, secondsPerMinute: SPM },
    months: { values: MONTHS },
    seasons: { values: SEASONS },
    isLeapYear: () => false,
    format: (time: number) => `t:${time}`,
    timeToComponents(time = 0) {
      let sec = time;
      const year = Math.floor(sec / (DPY * SPD));
      sec -= year * DPY * SPD;
      const day = Math.floor(sec / SPD);
      sec -= day * SPD;
      let dayOfMonth = day, month = 0;
      for (month = 0; month < MONTHS.length; month++) {
        if (dayOfMonth < MONTHS[month].days) break;
        dayOfMonth -= MONTHS[month].days;
      }
      const hour = Math.floor(sec / (SPM * MPH));
      sec -= hour * SPM * MPH;
      const minute = Math.floor(sec / SPM);
      sec -= minute * SPM;
      const dayOfWeek = Math.floor(time / SPD) % WEEKDAYS.length;
      return { year, day, dayOfMonth, month, dayOfWeek, hour, minute, second: sec, season: 0 };
    },
    componentsToTime(c: any) {
      return (c.year ?? 0) * DPY * SPD + (c.day ?? 0) * SPD + (c.hour ?? 0) * SPM * MPH + (c.minute ?? 0) * SPM + (c.second ?? 0);
    },
  };
}

let worldTime = 0;
let calendar: any;

interface Extras {
  modules?: string[];
  seasonsStars?: any;
  calendaria?: any;
  simpleCalendar?: any;
}

function installGame(withCalendar = true, extras: Extras = {}) {
  worldTime = 0;
  calendar = withCalendar ? makeCalendar() : null;
  const active = new Set(extras.modules ?? []);
  (global as any).game = {
    i18n: { localize: (k: string) => k },
    users: { get: jest.fn(), find: jest.fn() },
    modules: { get: (id: string) => (active.has(id) ? { id, active: true } : undefined) },
    seasonsStars: extras.seasonsStars,
    time: {
      get worldTime() { return worldTime; },
      get components() { return calendar ? calendar.timeToComponents(worldTime) : undefined; },
      calendar,
      advance: jest.fn(async (d: number) => { worldTime += d; return worldTime; }),
      set: jest.fn(async (t: number) => { worldTime = t; return t; }),
    },
  };
  (global as any).window = { SimpleCalendar: extras.simpleCalendar };
  if (extras.calendaria) (global as any).CALENDARIA = extras.calendaria;
  else delete (global as any).CALENDARIA;
}

// Minimal Seasons & Stars api: 1-based month/day, 0-based weekday, time block.
function fakeSeasonsStars() {
  return {
    api: {
      getCurrentDate: () => ({ year: 2024, month: 3, day: 15, weekday: 2, time: { hour: 8, minute: 30, second: 0 } }),
      getMonthNames: () => MONTHS.map((m) => m.name),
      getWeekdayNames: () => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      getSeasonInfo: () => ({ name: 'Spring', icon: 'spring' }),
      getSunriseSunset: () => ({ sunrise: 6 * 3600, sunset: 18 * 3600 }),
      getActiveCalendar: () => ({ time: { hoursInDay: 24, minutesInHour: 60, secondsInMinute: 60 } }),
      formatDate: () => 'March 15, 2024',
      advanceYears: jest.fn(), advanceMonths: jest.fn(), advanceWeeks: jest.fn(),
      advanceDays: jest.fn(async (d: number) => { worldTime += d * SPD; }),
      advanceHours: jest.fn(async (h: number) => { worldTime += h * SPM * MPH; }),
      advanceMinutes: jest.fn(async (m: number) => { worldTime += m * SPM; }),
      setCurrentDate: jest.fn(async () => true),
    },
  };
}

/**
 * Minimal Simple Calendar / Reborn api (window.SimpleCalendar.api). The SC
 * clock mirrors game.time here (SC's default "mixed" integration mode), so
 * changeDate drives worldTime directly.
 */
function fakeSimpleCalendar() {
  return {
    api: {
      timestamp: () => worldTime,
      timestampToDate: () => ({
        year: 2024, month: 2, day: 14, dayOfTheWeek: 1, hour: 0, minute: 0, second: 0,
        display: { date: 'March 15, 2024', time: '00:00:00', monthName: 'March', weekday: 'Mon' },
        currentSeason: { name: 'Spring' }, sunrise: 6 * 3600, sunset: 18 * 3600,
      }),
      getCurrentCalendar: () => ({
        time: { hoursInDay: 24, minutesInHour: 60, secondsInMinute: 60 },
        months: MONTHS.map((m) => ({ numberOfDays: m.days })),
        weekdays: WEEKDAYS,
      }),
      getAllMoons: () => [],
      setDate: jest.fn(),
      changeDate: jest.fn((interval: any) => { worldTime += interval.seconds ?? 0; return true; }),
    },
  };
}

// Minimal Calendaria api (globalThis.CALENDARIA.api): 1-based month/day.
function fakeCalendaria() {
  return {
    api: {
      getCurrentDateTime: () => ({ year: 2024, month: 3, day: 15, dayOfWeek: 2, hour: 8, minute: 30, second: 0, season: 0 }),
      getCurrentSeason: () => ({ name: 'Spring' }),
      getAllMoonPhases: () => [],
      getSunrise: () => 6,
      getSunset: () => 18,
      advanceTime: jest.fn(async (s: number) => { worldTime += s; return worldTime; }),
      setDateTime: jest.fn(async () => worldTime),
    },
  };
}

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/time');
/* eslint-enable @typescript-eslint/no-var-requires */

function getHandler(actionType: string) {
  const route = router.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}


beforeEach(() => installGame(true));

describe('time router', () => {
  test('registers all five time actions', () => {
    const types = router.routes.map((r: any) => r.actionType).sort();
    expect(types).toEqual(['advance-time', 'advance-time-to', 'get-time', 'set-time', 'set-time-date']);
  });

  test('get-time reports built-in components and structure', async () => {
    worldTime = 5 * SPD + 8 * SPM * MPH + 30 * SPM; // day 5 (Jan 6), 08:30
    const s = makeSocket();
    await getHandler('get-time')({ requestId: 'r1' }, s);
    const msg = s.last();
    expect(msg.type).toBe('get-time-result');
    expect(msg.error).toBeUndefined();
    expect(msg.source).toBe('foundry-core');
    expect(msg.worldTime).toBe(worldTime);
    expect(msg.components).toMatchObject({ year: 0, month: 1, monthName: 'January', day: 6, hour: 8, minute: 30 });
    expect(msg.calendar.months).toHaveLength(12);
    expect(msg.calendar.weekdays).toHaveLength(7);
  });

  test('set-time advances by the delta to reach the requested time', async () => {
    worldTime = 1000;
    const s = makeSocket();
    await getHandler('set-time')({ requestId: 'r', time: 5000 }, s);
    expect((game.time as any).advance).toHaveBeenCalledWith(4000);
    expect(s.last()).toMatchObject({ type: 'set-time-result', worldTime: 5000 });
  });

  test('set-time rejects missing/non-numeric time', async () => {
    const s = makeSocket();
    await getHandler('set-time')({ requestId: 'r' }, s);
    expect(s.last().error).toMatch(/time/i);

    await getHandler('set-time')({ requestId: 'r', time: 'abc' }, s);
    expect(s.last().error).toMatch(/time/i);
    expect((game.time as any).advance).not.toHaveBeenCalled();
  });

  test('set-time rejects an empty string and Infinity without a clock change', async () => {
    worldTime = 1000;
    const s = makeSocket();
    for (const time of ['', '  ', Infinity, 'Infinity', true]) {
      await getHandler('set-time')({ requestId: 'r', time }, s);
      expect(s.last().error).toMatch(/time/i);
    }
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(worldTime).toBe(1000);
  });

  test('advance-time rejects a duration part that is not a finite number', async () => {
    const s = makeSocket();
    for (const dur of [{ days: 'abc' }, { hours: '' }, { seconds: Infinity }, { minutes: NaN }, { weeks: true }]) {
      await getHandler('advance-time')({ requestId: 'r', ...dur }, s);
      expect(s.last().error).toMatch(/must be a finite number/);
    }
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('advance-time accepts a numeric string', async () => {
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', hours: '2' }, s);
    expect(s.last().advancedSeconds).toBe(2 * 3600);
  });

  test('advance-time rejects a month count above the bound', async () => {
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', months: 1e9 }, s);
    expect(s.last().error).toMatch(/'months' must be between/);
    await getHandler('advance-time')({ requestId: 'r', months: -1e9 }, s);
    expect(s.last().error).toMatch(/'months' must be between/);
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('advance-time rejects a duration whose total is not finite', async () => {
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', years: 1e305 }, s);
    expect(s.last().error).toMatch(/too large/);
    await getHandler('advance-time')({ requestId: 'r', seconds: 1.7e308, minutes: 1e307 }, s);
    expect(s.last().error).toMatch(/too large/);
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('set-time-date rejects a date whose world time is not finite', async () => {
    const s = makeSocket();
    await getHandler('set-time-date')({ requestId: 'r', year: 1e305 }, s);
    expect(s.last().error).toMatch(/out of range/);
    expect((game.time as any).set).not.toHaveBeenCalled();
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('set-time-date rejects a field that is not a finite number', async () => {
    const s = makeSocket();
    await getHandler('set-time-date')({ requestId: 'r', year: 1, month: 'abc', day: 1 }, s);
    expect(s.last().error).toMatch(/'month' must be a finite number/);
    await getHandler('set-time-date')({ requestId: 'r', year: Infinity }, s);
    expect(s.last().error).toMatch(/'year' must be a finite number/);
    expect((game.time as any).set).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('advance-time-to rejects an hour that is not a finite number', async () => {
    const s = makeSocket();
    await getHandler('advance-time-to')({ requestId: 'r', target: 'dawn', hour: 'abc' }, s);
    expect(s.last().error).toMatch(/'hour' must be a finite number/);
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('advance-time-to rejects an hour outside the day', async () => {
    const s = makeSocket();
    for (const hour of [1e306, 1e6, 25, -1]) {
      await getHandler('advance-time-to')({ requestId: 'r', target: 'dawn', hour }, s);
      expect(s.last().error).toMatch(/'hour' must be from 0 to 24/);
    }
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('advance-time advances 8 hours', async () => {
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', hours: 8 }, s);
    expect((game.time as any).advance).toHaveBeenCalledWith(8 * SPM * MPH);
    expect(s.last().advancedSeconds).toBe(8 * 3600);
    expect(worldTime).toBe(8 * 3600);
  });

  test('advance-time advances one calendar-aware month (January = 31 days)', async () => {
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', months: 1 }, s);
    expect(s.last().advancedSeconds).toBe(31 * SPD);
  });

  test('advance-time by months uses the leap length of a month in a leap year', async () => {
    calendar.isLeapYear = (year: number) => year === 1;
    const s = makeSocket();

    worldTime = DPY * SPD + (31 + 9) * SPD; // 10 February, year 1
    await getHandler('advance-time')({ requestId: 'r', months: 1 }, s);
    expect(s.last().advancedSeconds).toBe(29 * SPD);

    worldTime = DPY * SPD + (31 + 28 + 9) * SPD; // a date in March, year 1
    await getHandler('advance-time')({ requestId: 'r', months: -1 }, s);
    expect(s.last().advancedSeconds).toBe(-29 * SPD);

    worldTime = 340 * SPD; // December, year 0: the leap February is in the next year
    await getHandler('advance-time')({ requestId: 'r', months: 3 }, s);
    expect(s.last().advancedSeconds).toBe((31 + 31 + 29) * SPD);
  });

  test('advance-time refuses a fraction of a month', async () => {
    const s = makeSocket();
    for (const months of [0.5, 1.5, -0.5]) {
      await getHandler('advance-time')({ requestId: 'r', months }, s);
      expect(s.last().error).toBe("'months' must be an integer");
    }
    expect((game.time as any).advance).not.toHaveBeenCalled();
  });

  test('a calendar with no daysPerYear still advances, and refuses only years', async () => {
    calendar.days.daysPerYear = undefined;
    const s = makeSocket();

    await getHandler('advance-time')({ requestId: 'r', hours: 1 }, s);
    expect(s.last().advancedSeconds).toBe(3600);

    await getHandler('advance-time')({ requestId: 'r', years: 1 }, s);
    expect(s.last().error).toBe("This calendar gives no days per year. Use 'days' instead of 'years'.");
    expect(worldTime).toBe(3600);
  });

  test('advance-time accepts bare negative seconds to rewind', async () => {
    worldTime = 5000;
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', seconds: -500 }, s);
    expect(s.last().advancedSeconds).toBe(-500);
    expect(worldTime).toBe(4500);
  });

  test('advance-time rejects an empty duration', async () => {
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r' }, s);
    expect(s.last().error).toMatch(/at least one duration/);
    expect((game.time as any).advance).not.toHaveBeenCalled();
  });

  test('set-time-date sets an absolute date via componentsToTime', async () => {
    const s = makeSocket();
    // March 1, year 1, 00:00 → dayOfYear = 31 (Jan) + 28 (Feb) + 0 = 59
    await getHandler('set-time-date')({ requestId: 'r', year: 1, month: 3, day: 1 }, s);
    const expected = 1 * DPY * SPD + 59 * SPD;
    expect((game.time as any).set).toHaveBeenCalledWith(expected);
    expect(worldTime).toBe(expected);
  });

  test.each([
    [{ year: 1, month: 0, day: 5 }, "'month' must be 1 or more"],
    [{ year: 1, month: -3, day: 1 }, "'month' must be 1 or more"],
    [{ year: 1, month: 1, day: 0 }, "'day' must be 1 or more"],
    [{ year: 1, month: 1.5, day: 1 }, "'month' must be an integer"],
    [{ year: 1.5 }, "'year' must be an integer"],
    [{ hour: -1 }, "'hour' must be 0 or more"],
    [{ minute: -5 }, "'minute' must be 0 or more"],
    [{ second: 0.5 }, "'second' must be an integer"],
    [{ year: 1, month: 13, day: 1 }, "'month' must be from 1 to 12"],
    [{ year: 1, month: 1, day: 40 }, "'day' must be from 1 to 31"],
    [{ year: 1, month: 2, day: 29 }, "'day' must be from 1 to 28"],
    [{ day: 32 }, "'day' must be from 1 to 31"],
    [{ hour: 24 }, "'hour' must be from 0 to 23"],
    [{ hour: 99 }, "'hour' must be from 0 to 23"],
    [{ minute: 60 }, "'minute' must be from 0 to 59"],
    [{ second: 60 }, "'second' must be from 0 to 59"],
  ])('set-time-date refuses %j', async (date, text) => {
    const s = makeSocket();
    await getHandler('set-time-date')({ requestId: 'r', ...date }, s);
    expect(s.last().error).toBe(text);
    expect((game.time as any).set).not.toHaveBeenCalled();
    expect(worldTime).toBe(0);
  });

  test('set-time-date accepts the last value of each field, and 29 February in a leap year', async () => {
    const s = makeSocket();
    await getHandler('set-time-date')({ requestId: 'r', year: 1, month: 12, day: 31, hour: 23, minute: 59, second: 59 }, s);
    expect(s.last().error).toBeUndefined();
    expect(s.last().components).toMatchObject({ year: 1, month: 12, day: 31, hour: 23, minute: 59, second: 59 });

    calendar.isLeapYear = () => true;
    await getHandler('set-time-date')({ requestId: 'r', year: 4, month: 2, day: 29 }, s);
    expect(s.last().error).toBeUndefined();
  });

  test('set-time-date applies the lower limits before a calendar module gets the date', async () => {
    const sc = fakeSimpleCalendar();
    installGame(true, { simpleCalendar: sc, modules: ['foundryvtt-simple-calendar'] });
    const s = makeSocket();

    await getHandler('set-time-date')({ requestId: 'r', month: 0, day: 0 }, s);

    expect(s.last().error).toBe("'month' must be 1 or more");
    expect(sc.api.setDate).not.toHaveBeenCalled();
  });

  test('advance-time-to advances to the next dawn (06:00)', async () => {
    worldTime = 8 * SPM * MPH; // 08:00 → next dawn is tomorrow 06:00
    const s = makeSocket();
    await getHandler('advance-time-to')({ requestId: 'r', target: 'dawn' }, s);
    const msg = s.last();
    expect(msg.deltaSeconds).toBe(22 * 3600);
    expect(msg.target).toBe('dawn');
    expect(msg.advanced).toBe(true);
  });

  test('advance-time-to with advance:false computes the target without moving the clock', async () => {
    worldTime = 3600; // 01:00
    const s = makeSocket();
    await getHandler('advance-time-to')({ requestId: 'r', target: 'noon', advance: false }, s);
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(s.last().targetWorldTime).toBe(12 * 3600);
    expect(worldTime).toBe(3600);
  });

  test('advance-time-to names no target when only an hour is given', async () => {
    const s = makeSocket();
    await getHandler('advance-time-to')({ requestId: 'r', hour: 15, advance: false }, s);
    expect(s.last().target).toBeNull();
    expect(s.last().targetWorldTime).toBe(15 * 3600);

    await getHandler('advance-time-to')({ requestId: 'r', advance: false }, s);
    expect(s.last().target).toBe('dawn');
    await getHandler('advance-time-to')({ requestId: 'r', target: 'noon', hour: 12, advance: false }, s);
    expect(s.last().target).toBe('noon');
  });

  test('get-time falls back to bare world-time when no calendar exists', async () => {
    installGame(false);
    worldTime = 4242;
    const s = makeSocket();
    await getHandler('get-time')({ requestId: 'r' }, s);
    expect(s.last().source).toBe('world-time');
    expect(s.last().worldTime).toBe(4242);
    expect(s.last().components).toBeNull();
  });

  test('advance-time still advances bare seconds without a calendar', async () => {
    installGame(false);
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', seconds: 3600 }, s);
    expect((game.time as any).advance).toHaveBeenCalledWith(3600);
    expect(s.last().advancedSeconds).toBe(3600);
    expect(worldTime).toBe(3600);
  });

  test('advance-time rejects non-second durations without a calendar', async () => {
    installGame(false);
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', hours: 3 }, s);
    expect(s.last().error).toMatch(/only 'seconds'/);
  });

  test('write actions require GM when a userId resolves to a non-GM', async () => {
    (global as any).game.users.get = jest.fn(() => ({ id: 'p', name: 'Player', isGM: false }));
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', userId: 'p', hours: 1 }, s);
    expect(s.last().error).toMatch(/must be a GM/);

    await getHandler('set-time')({ requestId: 'r', userId: 'p', time: 0 }, s);
    expect(s.last().error).toMatch(/must be a GM/);
    expect((game.time as any).advance).not.toHaveBeenCalled();
  });
});

describe('calendar provider detection', () => {
  async function get(): Promise<any> {
    const s = makeSocket();
    await getHandler('get-time')({ requestId: 'r' }, s);
    return s.last();
  }

  test('Seasons & Stars wins and normalizes to 1-based month/day, 0-based weekday', async () => {
    installGame(true, { seasonsStars: fakeSeasonsStars() });
    const msg = await get();
    expect(msg.source).toBe('seasons-and-stars');
    expect(msg.components).toMatchObject({
      year: 2024, month: 3, monthName: 'March', day: 15, weekday: 2, weekdayName: 'Tue', hour: 8, minute: 30, seasonName: 'Spring',
    });
  });

  test('S&S beats a co-present Simple Calendar API (compat-bridge trap)', async () => {
    // The S&S compat bridge injects window.SimpleCalendar and a fake active
    // foundryvtt-simple-calendar module. S&S must still win.
    installGame(true, {
      seasonsStars: fakeSeasonsStars(),
      simpleCalendar: fakeSimpleCalendar(),
      modules: ['foundryvtt-simple-calendar'],
    });
    expect((await get()).source).toBe('seasons-and-stars');
  });

  test('window.SimpleCalendar without an active SC module is not Simple Calendar', async () => {
    installGame(true, { simpleCalendar: fakeSimpleCalendar() });
    expect((await get()).source).toBe('foundry-core');
  });

  test('Simple Calendar Reborn (foundryvtt-simple-calendar-reborn active) is detected as simple-calendar', async () => {
    installGame(true, { simpleCalendar: fakeSimpleCalendar(), modules: ['foundryvtt-simple-calendar-reborn'] });
    expect((await get()).source).toBe('simple-calendar');
  });

  test('Calendaria is detected (before foundry-core) and reports 1-based components', async () => {
    installGame(true, { calendaria: fakeCalendaria() });
    const msg = await get();
    expect(msg.source).toBe('calendaria');
    expect(msg.components).toMatchObject({ year: 2024, month: 3, monthName: 'March', day: 15, weekday: 2, hour: 8, minute: 30, seasonName: 'Spring' });
  });

  test('an active simple-timekeeping module relabels the foundry-core source', async () => {
    installGame(true, { modules: ['simple-timekeeping'] });
    expect((await get()).source).toBe('simple-timekeeping');
  });

  test('Seasons & Stars advance uses the native advanceHours method', async () => {
    const ss = fakeSeasonsStars();
    installGame(true, { seasonsStars: ss });
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', hours: 2 }, s);
    expect(ss.api.advanceHours).toHaveBeenCalledWith(2);
    expect(s.last().advancedSeconds).toBe(2 * 3600);
    expect(worldTime).toBe(2 * 3600);
  });

  test('Calendaria advance goes through calendaria.api.advanceTime with core-derived seconds', async () => {
    const cal = fakeCalendaria();
    installGame(true, { calendaria: cal });
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', hours: 3 }, s);
    expect(cal.api.advanceTime).toHaveBeenCalledWith(3 * 3600);
    expect(s.last().advancedSeconds).toBe(3 * 3600);
  });

  test('Simple Calendar advance goes through changeDate, not a raw game.time write', async () => {
    const sc = fakeSimpleCalendar();
    installGame(true, { simpleCalendar: sc, modules: ['foundryvtt-simple-calendar'] });
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', hours: 2 }, s);
    expect(sc.api.changeDate).toHaveBeenCalledWith({ seconds: 2 * 3600 });
    // The SC clock drove worldTime (mixed mode), thus no raw advance is needed.
    expect((game.time as any).advance).not.toHaveBeenCalled();
    expect(s.last().advancedSeconds).toBe(2 * 3600);
    expect(worldTime).toBe(2 * 3600);
  });

  test("SC 'none'-mode advance reconciles game.time.worldTime to SC's clock", async () => {
    // In SC "none" mode changeDate moves only SC's internal clock. The advance
    // must go through SC, then sync world-time to SC's clock, like setDate does.
    let scTs = 500;
    const sc = {
      api: {
        timestamp: () => scTs,
        timestampToDate: () => ({ year: 2024, month: 0, day: 0, dayOfTheWeek: 0, hour: 0, minute: 8, second: 20, display: {} }),
        getCurrentCalendar: () => ({ time: { hoursInDay: 24, minutesInHour: 60, secondsInMinute: 60 }, months: MONTHS.map((m) => ({ numberOfDays: m.days })), weekdays: WEEKDAYS }),
        getAllMoons: () => [],
        setDate: jest.fn(),
        changeDate: jest.fn((interval: any) => { scTs += interval.seconds ?? 0; return true; }),
      },
    };
    installGame(true, { simpleCalendar: sc, modules: ['foundryvtt-simple-calendar'] });
    worldTime = 0; // diverged from SC's clock (500)
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', seconds: 3600 }, s);
    expect(sc.api.changeDate).toHaveBeenCalledWith({ seconds: 3600 });
    expect(s.last().advancedSeconds).toBe(3600);
    expect(worldTime).toBe(4100); // synced to SC's clock (500 + 3600)
  });

  test('a refused Simple Calendar changeDate is reported, not silently ignored', async () => {
    const sc = fakeSimpleCalendar();
    sc.api.changeDate = jest.fn((_interval: any) => false);
    installGame(true, { simpleCalendar: sc, modules: ['foundryvtt-simple-calendar'] });
    const s = makeSocket();
    await getHandler('advance-time')({ requestId: 'r', hours: 1 }, s);
    expect(sc.api.changeDate).toHaveBeenCalled();
    expect(s.last().error).toMatch(/no permission/);
    expect((game.time as any).advance).not.toHaveBeenCalled();
  });

  test('Simple Calendar setDate reconciles game.time.worldTime to the SC timestamp', async () => {
    // SC's world-time mode: setDate moves SC's date but leaves game.time.worldTime
    // behind, and a later advance then jumps. setDate must sync world-time to SC.
    let scTs = 0;
    const sc = {
      api: {
        timestamp: () => scTs,
        timestampToDate: () => ({ year: 2024, month: 0, day: 0, dayOfTheWeek: 0, hour: 10, minute: 30, second: 0, display: {} }),
        getCurrentCalendar: () => ({ time: { hoursInDay: 24, minutesInHour: 60, secondsInMinute: 60 }, months: MONTHS.map((m) => ({ numberOfDays: m.days })), weekdays: WEEKDAYS }),
        getAllMoons: () => [],
        setDate: jest.fn(() => { scTs = 10 * 3600 + 30 * 60; }), // SC internal -> 10:30, game.time untouched
      },
    };
    installGame(true, { simpleCalendar: sc, modules: ['foundryvtt-simple-calendar'] });
    worldTime = 127; // 00:02:07, diverged from SC's 10:30
    const s = makeSocket();
    await getHandler('set-time-date')({ requestId: 'r', hour: 10, minute: 30, second: 0 }, s);
    expect(sc.api.setDate).toHaveBeenCalled();
    expect(worldTime).toBe(10 * 3600 + 30 * 60); // reconciled to SC timestamp (37800)
  });

  test('Simple Calendar setDate gets the second under the key seconds', async () => {
    const sc = fakeSimpleCalendar();
    installGame(true, { simpleCalendar: sc, modules: ['foundryvtt-simple-calendar'] });

    await getHandler('set-time-date')({ requestId: 'r', hour: 6, minute: 0, second: 30 }, makeSocket());

    const sent = (sc.api.setDate as jest.Mock).mock.calls[0][0];
    expect(sent).toMatchObject({ hour: 6, minute: 0, seconds: 30 });
    expect(sent).not.toHaveProperty('second');
  });

  test('a refused Simple Calendar setDate is reported, not silently ignored', async () => {
    // setDate is synchronous and returns false when it refuses, most often a missing
    // SC "change date" permission. Reporting success there would be a lie.
    const sc = fakeSimpleCalendar();
    sc.api.setDate = jest.fn(() => false);
    installGame(true, { simpleCalendar: sc, modules: ['foundryvtt-simple-calendar'] });

    const s = makeSocket();
    await getHandler('set-time-date')({ requestId: 'r', year: 1, month: 3, day: 1 }, s);

    expect(sc.api.setDate).toHaveBeenCalled();
    expect(s.last().error).toMatch(/no permission to change the date/);
  });
});
