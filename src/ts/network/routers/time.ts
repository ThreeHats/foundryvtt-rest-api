import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertGM } from "../../utils/permissions";

export const router = new Router("timeRouter");

/**
 * Timekeeping for the /time endpoints. Providers normalize each calendar module
 * to one contract: 1-based month/day, 0-based weekday, names, h/m/s, optional
 * sunrise/sunset/moons, and a `source` label. First detect() to succeed wins:
 *
 *   seasons-and-stars -> simple-calendar (+Reborn) -> calendaria -> foundry-core -> world-time
 *
 * S&S must be checked before Simple Calendar: its compatibility bridge installs
 * window.SimpleCalendar and a fake foundryvtt-simple-calendar module, so an SC-first
 * check would route an S&S world through a lossy shim (simpleCalendarProvider.detect
 * holds the second guard). On v13+, Calendaria, Simple Timekeeping, SmallTime and
 * PF2e all keep time in core game.time, which foundry-core already reads. Only SC
 * and S&S are separate calendar engines.
 */

const DEFAULT_TARGET_HOURS: Record<string, number> = {
  midnight: 0,
  dawn: 6,
  noon: 12,
  dusk: 18,
};

interface Duration {
  years?: number;
  months?: number;
  weeks?: number;
  days?: number;
  hours?: number;
  minutes?: number;
  seconds?: number;
}

// Month and day are 1-based per the contract. Each provider reindexes.
interface AbsoluteDate {
  year?: number;
  month?: number;
  day?: number;
  hour?: number;
  minute?: number;
  second?: number;
}

interface CalendarReading {
  source: string;
  worldTime: number;
  display: string | null;
  components: Record<string, any> | null;
  sunrise?: number | null;
  sunset?: number | null;
  moons?: Array<{ name: string | null; phase: string | null; icon: string | null }>;
  calendar?: Record<string, any>;
}

interface CalendarProvider {
  readonly source: string;
  detect(): boolean;
  getCurrent(): CalendarReading;
  advance(dur: Duration): Promise<number>; // returns the seconds actually advanced
  setDate(date: AbsoluteDate): Promise<void>;
  advanceToTime(
    target: string,
    explicitHour: number | undefined,
    doAdvance: boolean,
  ): Promise<{ delta: number; targetWorldTime: number }>;
}

function localize(key: string | undefined): string | null {
  if (!key) return null;
  return (game.i18n?.localize(key) ?? key) || null;
}

function safeCall<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

/** A given field as a finite number, or undefined when the field is absent. */
function finiteField(name: string, value: any): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === "number" || (typeof value === "string" && value.trim() !== "") ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new Error(`'${name}' must be a finite number`);
  return n;
}

/** A date field: an integer, and not below `min` when one is given. */
function dateField(name: string, value: any, min?: number): number | undefined {
  const n = finiteField(name, value);
  if (n === undefined) return undefined;
  if (!Number.isInteger(n)) throw new Error(`'${name}' must be an integer`);
  if (min !== undefined && n < min) throw new Error(`'${name}' must be ${min} or more`);
  return n;
}

/** Refuses a given 1-based or 0-based field above the last value that the calendar has. */
function assertAtMost(name: string, value: number | undefined, first: number, last: number): void {
  if (value !== undefined && Number.isFinite(last) && value > last) {
    throw new Error(`'${name}' must be from ${first} to ${last}`);
  }
}

function calendarUnits(cal: any): { hoursPerDay: number; minutesPerHour: number; secondsPerMinute: number } {
  const d = cal?.days ?? {};
  return {
    hoursPerDay: d.hoursPerDay ?? 24,
    minutesPerHour: d.minutesPerHour ?? 60,
    secondsPerMinute: d.secondsPerMinute ?? 60,
  };
}

function secondsPerDay(cal: any): number {
  const { secondsPerMinute, minutesPerHour, hoursPerDay } = calendarUnits(cal);
  return secondsPerMinute * minutesPerHour * hoursPerDay;
}

// Always positive: wraps into the next day when the target already passed.
function forwardToTimeOfDay(curIntoDay: number, targetIntoDay: number, spd: number): number {
  let delta = targetIntoDay - curIntoDay;
  if (delta <= 0) delta += spd;
  if (!Number.isFinite(delta)) throw new Error("The time target is out of range");
  return delta;
}

function targetHourFor(target: string, explicitHour: number | undefined, hoursPerDay: number): number {
  if (explicitHour === undefined) {
    const hour = DEFAULT_TARGET_HOURS[target];
    if (hour === undefined) {
      throw new Error(`Unknown target '${target}' (expected dawn/noon/dusk/midnight or an explicit hour)`);
    }
    return hour;
  }
  if (explicitHour < 0 || explicitHour > hoursPerDay) {
    throw new Error(`'hour' must be from 0 to ${hoursPerDay}`);
  }
  return explicitHour;
}

function getSimpleCalendar(): any | null {
  const sc = (window as any).SimpleCalendar?.api;
  return sc && typeof sc.timestamp === "function" ? sc : null;
}

function getBuiltinCalendar(): any | null {
  const time = game.time as any;
  return time?.calendar && typeof time.calendar.timeToComponents === "function" ? time.calendar : null;
}

function getSeasonsStars(): any | null {
  const api = (game as any).seasonsStars?.api;
  return api && typeof api.getCurrentDate === "function" ? api : null;
}

function getCalendaria(): any | null {
  const api = (globalThis as any).CALENDARIA?.api;
  return api && typeof api.getCurrentDateTime === "function" ? api : null;
}

// Reshape the SC config to look like the built-in calendar, so secondsPerDay,
// durationToSeconds and monthsToDays also work on v12, which has no core calendar.
function getSimpleCalendarModel(): any | null {
  const sc = getSimpleCalendar();
  if (!sc || typeof sc.getCurrentCalendar !== "function") return null;
  const cfg = sc.getCurrentCalendar();
  const time = cfg?.time;
  const months = cfg?.months;
  if (!time || !Array.isArray(months) || months.length === 0) return null;

  const monthValues = months.map((m: any) => ({
    days: m.numberOfDays,
    leapDays: m.numberOfLeapYearDays ?? m.numberOfDays,
  }));
  return {
    days: {
      values: Array.isArray(cfg.weekdays) ? cfg.weekdays : [],
      daysPerYear: monthValues.reduce((sum: number, m: any) => sum + (m.days || 0), 0),
      hoursPerDay: time.hoursInDay,
      minutesPerHour: time.minutesInHour,
      secondsPerMinute: time.secondsInMinute,
    },
    months: { values: monthValues },
    timeToComponents: (worldTime: number) => {
      const date = sc.timestampToDate(worldTime);
      return {
        year: date.year,
        month: date.month ?? 0,
        dayOfMonth: date.day ?? 0,
        hour: date.hour ?? 0,
        minute: date.minute ?? 0,
        second: date.second ?? 0,
      };
    },
  };
}

const MAX_MONTHS = 120_000;

// Sums real month lengths, so advancement respects variable-length months and leap years.
function monthsToDays(cal: any, fromMonth: number, count: number, fromYear: number): number {
  if (!Number.isInteger(count)) throw new Error("'months' must be an integer");
  if (Math.abs(count) > MAX_MONTHS) throw new Error(`'months' must be between -${MAX_MONTHS} and ${MAX_MONTHS}`);
  const months = cal.months?.values ?? [];
  if (!months.length) return 0;
  const hasLeap = typeof cal.isLeapYear === "function";
  const daysIn = (index: number, year: number): number =>
    hasLeap && cal.isLeapYear(year) ? months[index].leapDays ?? months[index].days : months[index].days;
  let idx = fromMonth;
  let year = fromYear;
  let days = 0;
  for (let i = 0; i < Math.abs(count); i++) {
    if (count > 0) {
      days += daysIn(idx, year);
      idx += 1;
      if (idx === months.length) { idx = 0; year += 1; }
    } else {
      idx -= 1;
      if (idx < 0) { idx = months.length - 1; year -= 1; }
      days -= daysIn(idx, year);
    }
  }
  return days;
}

function durationToSeconds(cal: any, comps: any, dur: Duration): number {
  const { secondsPerMinute, minutesPerHour } = calendarUnits(cal);
  const daysPerYear = cal.days?.daysPerYear;
  const spd = secondsPerDay(cal);
  const weekdays = cal.days?.values?.length || 7;
  let seconds = 0;
  seconds += Number(dur.seconds || 0);
  seconds += Number(dur.minutes || 0) * secondsPerMinute;
  seconds += Number(dur.hours || 0) * secondsPerMinute * minutesPerHour;
  seconds += Number(dur.days || 0) * spd;
  seconds += Number(dur.weeks || 0) * weekdays * spd;
  if (dur.years) {
    // A year is `daysPerYear` days: no leap day.
    if (typeof daysPerYear !== "number") throw new Error("This calendar gives no days per year. Use 'days' instead of 'years'.");
    seconds += Number(dur.years) * daysPerYear * spd;
  }
  if (dur.months) {
    seconds += monthsToDays(cal, comps.month ?? 0, Number(dur.months), comps.year ?? 0) * spd;
  }
  if (!Number.isFinite(seconds)) throw new Error("The duration is too large");
  return seconds;
}

function readSimpleCalendar(): CalendarReading {
  const sc = getSimpleCalendar();
  const worldTime = game.time.worldTime;
  const date = sc.timestampToDate(sc.timestamp());
  const display = date.display ?? {};
  const moons = (typeof sc.getAllMoons === "function" ? sc.getAllMoons() : []) || [];
  return {
    source: "simple-calendar",
    worldTime,
    display: [display.date, display.time].filter(Boolean).join(" ") || null,
    components: {
      year: date.year,
      month: (date.month ?? 0) + 1, // SC months/days are 0-based
      monthName: display.monthName ?? null,
      day: (date.day ?? 0) + 1,
      weekday: date.dayOfTheWeek ?? null,
      weekdayName: display.weekday ?? null,
      hour: date.hour,
      minute: date.minute,
      second: date.second,
      seasonName: date.currentSeason?.name ?? null,
    },
    sunrise: date.sunrise ?? null, // absolute world-time timestamps
    sunset: date.sunset ?? null,
    moons: moons.map((m: any) => ({
      name: m.name ?? null,
      phase: m.currentPhase?.name ?? null,
      icon: m.currentPhase?.icon ?? null,
    })),
  };
}

function readBuiltinCalendar(source: string): CalendarReading {
  const cal = getBuiltinCalendar();
  const worldTime = game.time.worldTime;
  const comps = (game.time as any).components ?? cal.timeToComponents(worldTime);
  const monthDef = cal.months?.values?.[comps.month];
  const weekdayDef = cal.days?.values?.[comps.dayOfWeek];
  const seasonDef = typeof comps.season === "number" ? cal.seasons?.values?.[comps.season] : undefined;
  let timestamp: string | null = null;
  try {
    timestamp = cal.format(worldTime, "timestamp");
  } catch {
    /* formatter not configured */
  }
  return {
    source,
    worldTime,
    display: timestamp,
    components: {
      year: comps.year,
      month: monthDef?.ordinal ?? comps.month + 1,
      monthName: localize(monthDef?.name),
      day: (comps.dayOfMonth ?? 0) + 1,
      dayOfYear: (comps.day ?? 0) + 1,
      weekday: comps.dayOfWeek,
      weekdayName: localize(weekdayDef?.name),
      hour: comps.hour,
      minute: comps.minute,
      second: comps.second,
      season: comps.season ?? null,
      seasonName: localize(seasonDef?.name),
    },
    calendar: {
      name: cal.name,
      daysPerYear: cal.days?.daysPerYear,
      hoursPerDay: cal.days?.hoursPerDay,
      minutesPerHour: cal.days?.minutesPerHour,
      secondsPerMinute: cal.days?.secondsPerMinute,
      months: (cal.months?.values ?? []).map((m: any) => ({ name: localize(m.name), days: m.days })),
      weekdays: (cal.days?.values ?? []).map((d: any) => localize(d.name)),
      seasons: (cal.seasons?.values ?? []).map((s: any) => ({ name: localize(s.name) })),
    },
  };
}

function readSeasonsStars(): CalendarReading {
  const api = getSeasonsStars();
  const worldTime = game.time.worldTime;
  const date = api.getCurrentDate();
  const time = date.time ?? { hour: 0, minute: 0, second: 0 };
  const monthNames = safeCall(() => api.getMonthNames()) ?? [];
  const weekdayNames = safeCall(() => api.getWeekdayNames()) ?? [];
  const season = safeCall(() => api.getSeasonInfo(date));
  const display = safeCall(() => api.formatDate(date));

  // getSunriseSunset gives seconds from midnight, other providers absolute world
  // time. S&S returns a flat 06:00/18:00 unless the calendar defines seasons.
  let sunrise: number | null = null;
  let sunset: number | null = null;
  const sun = safeCall(() => api.getSunriseSunset(date));
  if (sun) {
    const u = calendarUnits(api.getActiveCalendar?.());
    const secondsIntoDay = (time.hour * u.minutesPerHour + time.minute) * u.secondsPerMinute + time.second;
    const startOfDay = worldTime - secondsIntoDay;
    sunrise = startOfDay + sun.sunrise;
    sunset = startOfDay + sun.sunset;
  }

  return {
    source: "seasons-and-stars",
    worldTime,
    display,
    components: {
      year: date.year,
      month: date.month, // S&S months/days are already 1-based
      monthName: monthNames[date.month - 1] ?? null,
      day: date.day,
      weekday: date.weekday, // 0-based
      weekdayName: weekdayNames[date.weekday] ?? null,
      hour: time.hour,
      minute: time.minute,
      second: time.second,
      seasonName: season?.name ?? null,
    },
    sunrise,
    sunset,
    // The S&S moon API is undocumented and unstable. Omit it rather than guess.
    moons: [],
  };
}

// S&S exposes units on getActiveCalendar().time and has no days block, so build
// one for calendarUnits().
function seasonsStarsUnits(api: any): any {
  const t = api.getActiveCalendar?.()?.time;
  return {
    days: {
      hoursPerDay: t?.hoursInDay ?? 24,
      minutesPerHour: t?.minutesInHour ?? 60,
      secondsPerMinute: t?.secondsInMinute ?? 60,
    },
  };
}

function readCalendaria(): CalendarReading {
  const api = getCalendaria();
  const worldTime = game.time.worldTime;
  const dt = api.getCurrentDateTime(); // 1-based month/day, 0-based dayOfWeek, season index
  const cal = getBuiltinCalendar(); // Calendaria drives core game.time, so names live here
  const monthDef = cal?.months?.values?.[(dt.month ?? 1) - 1];
  const weekdayDef = typeof dt.dayOfWeek === "number" ? cal?.days?.values?.[dt.dayOfWeek] : undefined;
  const season = safeCall(() => api.getCurrentSeason());
  const moonPhases = safeCall(() => api.getAllMoonPhases()) ?? [];

  // These return hours as a float. Normalize them to absolute world time.
  const u = calendarUnits(cal);
  const secondsPerHour = u.minutesPerHour * u.secondsPerMinute;
  const secondsIntoDay = (dt.hour * u.minutesPerHour + dt.minute) * u.secondsPerMinute + dt.second;
  const startOfDay = worldTime - secondsIntoDay;
  const srHours = safeCall(() => api.getSunrise());
  const ssHours = safeCall(() => api.getSunset());

  return {
    source: "calendaria",
    worldTime,
    display: null,
    components: {
      year: dt.year,
      month: dt.month,
      monthName: localize(monthDef?.name),
      day: dt.day,
      weekday: dt.dayOfWeek ?? null,
      weekdayName: localize(weekdayDef?.name),
      hour: dt.hour,
      minute: dt.minute,
      second: dt.second,
      season: dt.season ?? null,
      seasonName: season?.name ? localize(season.name) : null,
    },
    sunrise: typeof srHours === "number" ? startOfDay + Math.round(srHours * secondsPerHour) : null,
    sunset: typeof ssHours === "number" ? startOfDay + Math.round(ssHours * secondsPerHour) : null,
    moons: (Array.isArray(moonPhases) ? moonPhases : []).map((m: any) => ({
      name: m?.name ?? m?.moonName ?? null,
      phase: m?.phase?.name ?? m?.phaseName ?? null,
      icon: m?.phase?.icon ?? m?.icon ?? null,
    })),
  };
}

const seasonsStarsProvider: CalendarProvider = {
  source: "seasons-and-stars",
  detect: () => getSeasonsStars() != null,
  getCurrent: () => readSeasonsStars(),
  advance: async (dur) => {
    const api = getSeasonsStars();
    const before = game.time.worldTime;
    // Native calendar-aware advances, coarse to fine. A negative value rewinds.
    // There is no native seconds method, and S&S keeps its clock in game.time on v13+.
    if (dur.years) await api.advanceYears(Number(dur.years));
    if (dur.months) await api.advanceMonths(Number(dur.months));
    if (dur.weeks) await api.advanceWeeks(Number(dur.weeks));
    if (dur.days) await api.advanceDays(Number(dur.days));
    if (dur.hours) await api.advanceHours(Number(dur.hours));
    if (dur.minutes) await api.advanceMinutes(Number(dur.minutes));
    if (dur.seconds) await (game.time as any).advance(Number(dur.seconds));
    return game.time.worldTime - before;
  },
  setDate: async (date) => {
    const api = getSeasonsStars();
    const cur = api.getCurrentDate();
    const time = cur.time ?? { hour: 0, minute: 0, second: 0 };
    // S&S months and days are already 1-based.
    await api.setCurrentDate({
      year: date.year ?? cur.year,
      month: date.month ?? cur.month,
      day: date.day ?? cur.day,
      weekday: cur.weekday,
      time: {
        hour: date.hour ?? time.hour,
        minute: date.minute ?? time.minute,
        second: date.second ?? time.second,
      },
    });
  },
  advanceToTime: async (target, explicitHour, doAdvance) => {
    const api = getSeasonsStars();
    const worldTime = game.time.worldTime;
    const date = api.getCurrentDate();
    const time = date.time ?? { hour: 0, minute: 0, second: 0 };
    const u = calendarUnits(seasonsStarsUnits(api));
    const secondsPerHour = u.minutesPerHour * u.secondsPerMinute;
    const spd = u.hoursPerDay * secondsPerHour;
    const curIntoDay = (time.hour * u.minutesPerHour + time.minute) * u.secondsPerMinute + time.second;

    let targetIntoDay: number;
    const sun = target === "dawn" || target === "dusk" ? (explicitHour === undefined ? safeCall(() => api.getSunriseSunset(date)) : null) : null;
    if (sun) {
      targetIntoDay = target === "dawn" ? sun.sunrise : sun.sunset;
    } else {
      const targetHour = targetHourFor(target, explicitHour, u.hoursPerDay);
      targetIntoDay = targetHour * secondsPerHour;
    }

    const delta = forwardToTimeOfDay(curIntoDay, targetIntoDay, spd);
    const targetWorldTime = worldTime + delta;
    if (doAdvance) await (game.time as any).advance(delta);
    return { delta, targetWorldTime };
  },
};

const simpleCalendarProvider: CalendarProvider = {
  source: "simple-calendar",
  detect: () => {
    if (!getSimpleCalendar()) return false;
    // Second guard against the S&S bridge's fake window.SimpleCalendar: require a
    // real SC (or Reborn) module to be active.
    return !!(
      game.modules.get("foundryvtt-simple-calendar")?.active ||
      game.modules.get("foundryvtt-simple-calendar-reborn")?.active
    );
  },
  getCurrent: () => readSimpleCalendar(),
  advance: async (dur) => {
    const sc = getSimpleCalendar();
    const model = getSimpleCalendarModel();
    if (!model) return worldTimeProvider.advance(dur);
    const comps = model.timeToComponents(game.time.worldTime);
    const seconds = durationToSeconds(model, comps, dur);
    if (typeof sc.changeDate !== "function") {
      // Very old SC builds without changeDate: raw world-time advance.
      await (game.time as any).advance(seconds);
      return seconds;
    }
    // A direct game.time write leaves the SC clock behind in "none" and "mixed"
    // world-time modes. changeDate moves it and obeys SC permissions.
    const before = sc.timestamp();
    const ok = sc.changeDate({ seconds });
    if (ok === false) {
      throw new Error(
        "Simple Calendar refused the time change. The acting user has no permission to change the date."
      );
    }
    // Resync world time to the SC clock, as setDate also does.
    const target = sc.timestamp();
    const delta = target - game.time.worldTime;
    if (delta !== 0) await (game.time as any).advance(delta);
    return target - before;
  },
  setDate: async (date) => {
    const sc = getSimpleCalendar();
    // setDate is synchronous and returns false when it refuses, usually a missing
    // SC "change date" permission. Ignoring that would report a false success.
    const ok = sc.setDate({
      year: date.year,
      month: date.month !== undefined ? date.month - 1 : undefined, // SC months/days are 0-based
      day: date.day !== undefined ? date.day - 1 : undefined,
      hour: date.hour,
      minute: date.minute,
      seconds: date.second, // SC reads `seconds` here
    });
    if (ok === false) {
      throw new Error(
        "Simple Calendar refused the date change. The acting user has no permission to change the date."
      );
    }
    // Depending on the SC integration mode, setDate can leave game.time.worldTime
    // stale, and the next advance then jumps. Resync now: the SC date is correct.
    const target = sc.timestamp();
    const delta = target - game.time.worldTime;
    if (delta !== 0) await (game.time as any).advance(delta);
  },
  advanceToTime: async (target, explicitHour, doAdvance) => {
    const sc = getSimpleCalendar();
    const model = getSimpleCalendarModel();
    if (!model) throw new Error("No calendar is available to compute a time-of-day target");
    const worldTime = game.time.worldTime;
    const spd = secondsPerDay(model);

    let delta: number;
    if ((target === "dawn" || target === "dusk") && explicitHour === undefined) {
      // SC sunrise/sunset are season-aware and already absolute timestamps.
      const nowTs = sc.timestamp();
      const pick = (ts: number) => (target === "dawn" ? sc.timestampToDate(ts).sunrise : sc.timestampToDate(ts).sunset);
      let t = pick(nowTs);
      if (!(t > nowTs)) t = pick(nowTs + spd);
      delta = t - nowTs;
      if (!Number.isFinite(delta)) throw new Error("The time target is out of range");
    } else {
      const u = calendarUnits(model);
      const comps = model.timeToComponents(worldTime);
      const targetHour = targetHourFor(target, explicitHour, u.hoursPerDay);
      const curIntoDay = (comps.hour * u.minutesPerHour + comps.minute) * u.secondsPerMinute + comps.second;
      const targetIntoDay = targetHour * u.minutesPerHour * u.secondsPerMinute;
      delta = forwardToTimeOfDay(curIntoDay, targetIntoDay, spd);
    }

    const targetWorldTime = worldTime + delta;
    if (doAdvance) await (game.time as any).advance(delta);
    return { delta, targetWorldTime };
  },
};

const calendariaProvider: CalendarProvider = {
  source: "calendaria",
  detect: () => getCalendaria() != null,
  getCurrent: () => readCalendaria(),
  advance: async (dur) => {
    // Calendaria wraps core game.time, so use the core calendar for the week,
    // month and year math and advance through the Calendaria API.
    const cal = getBuiltinCalendar();
    if (!cal) return worldTimeProvider.advance(dur);
    const api = getCalendaria();
    const before = game.time.worldTime;
    const comps = (game.time as any).components ?? cal.timeToComponents(before);
    const seconds = durationToSeconds(cal, comps, dur);
    await api.advanceTime(seconds); // a bare number is interpreted as seconds
    return game.time.worldTime - before;
  },
  setDate: async (date) => {
    const api = getCalendaria();
    // setDateTime forwards to game.time.set, which zeroes any omitted field rather
    // than merging it, so fill from the current date. Month and day are 1-based.
    const cur = api.getCurrentDateTime();
    await api.setDateTime({
      year: date.year ?? cur.year,
      month: date.month ?? cur.month,
      day: date.day ?? cur.day,
      hour: date.hour ?? cur.hour,
      minute: date.minute ?? cur.minute,
      second: date.second ?? cur.second,
    });
  },
  advanceToTime: async (target, explicitHour, doAdvance) => {
    const api = getCalendaria();
    const cal = getBuiltinCalendar();
    const u = calendarUnits(cal);
    const worldTime = game.time.worldTime;
    const dt = api.getCurrentDateTime();
    const secondsPerHour = u.minutesPerHour * u.secondsPerMinute;
    const spd = u.hoursPerDay * secondsPerHour;
    const curIntoDay = (dt.hour * u.minutesPerHour + dt.minute) * u.secondsPerMinute + dt.second;

    let targetIntoDay: number;
    if ((target === "dawn" || target === "dusk") && explicitHour === undefined) {
      // Calendaria reports these as float hours. Use the fixed hours when it
      // gives none.
      const h = target === "dawn" ? safeCall(() => api.getSunrise()) : safeCall(() => api.getSunset());
      targetIntoDay = (typeof h === "number" ? h : DEFAULT_TARGET_HOURS[target]) * secondsPerHour;
    } else {
      const targetHour = targetHourFor(target, explicitHour, u.hoursPerDay);
      targetIntoDay = targetHour * secondsPerHour;
    }

    const delta = forwardToTimeOfDay(curIntoDay, targetIntoDay, spd);
    const targetWorldTime = worldTime + delta;
    if (doAdvance) await api.advanceTime(delta);
    return { delta, targetWorldTime };
  },
};

const foundryCoreProvider: CalendarProvider = {
  // Simple Timekeeping is a premium module with no public API, but it stores time
  // in core game.time, so only the source label changes.
  get source() {
    return game.modules.get("simple-timekeeping")?.active ? "simple-timekeeping" : "foundry-core";
  },
  detect: () => getBuiltinCalendar() != null,
  getCurrent() {
    return readBuiltinCalendar(this.source);
  },
  advance: async (dur) => {
    const cal = getBuiltinCalendar();
    const comps = (game.time as any).components ?? cal.timeToComponents(game.time.worldTime);
    const seconds = durationToSeconds(cal, comps, dur);
    await (game.time as any).advance(seconds);
    return seconds;
  },
  setDate: async (date) => {
    const cal = getBuiltinCalendar();
    const comps = (game.time as any).components ?? cal.timeToComponents(game.time.worldTime);
    const year = date.year ?? comps.year;
    const monthIndex = date.month !== undefined ? date.month - 1 : comps.month;
    const dayOfMonth = date.day !== undefined ? date.day - 1 : comps.dayOfMonth;
    const months = cal.months?.values ?? [];
    const leap = typeof cal.isLeapYear === "function" ? cal.isLeapYear(year) : false;
    // Without these limits the calendar carries the excess into the next month, day or year.
    const units = calendarUnits(cal);
    if (months.length) assertAtMost("month", date.month, 1, months.length);
    const monthDef = months[monthIndex];
    if (monthDef) assertAtMost("day", date.day, 1, leap ? monthDef.leapDays ?? monthDef.days : monthDef.days);
    assertAtMost("hour", date.hour, 0, units.hoursPerDay - 1);
    assertAtMost("minute", date.minute, 0, units.minutesPerHour - 1);
    assertAtMost("second", date.second, 0, units.secondsPerMinute - 1);
    let dayOfYear = 0;
    for (let i = 0; i < monthIndex && i < months.length; i++) {
      dayOfYear += leap ? months[i].leapDays ?? months[i].days : months[i].days;
    }
    dayOfYear += dayOfMonth;
    const target = cal.componentsToTime({
      year,
      day: dayOfYear,
      hour: date.hour ?? comps.hour,
      minute: date.minute ?? comps.minute,
      second: date.second ?? comps.second,
    });
    if (!Number.isFinite(target)) throw new Error("The date is out of range");
    if (typeof (game.time as any).set === "function") {
      await (game.time as any).set(target);
    } else {
      await (game.time as any).advance(target - game.time.worldTime);
    }
  },
  advanceToTime: async (target, explicitHour, doAdvance) => {
    const cal = getBuiltinCalendar();
    const worldTime = game.time.worldTime;
    const u = calendarUnits(cal);
    const spd = secondsPerDay(cal);
    const comps = (game.time as any).components ?? cal.timeToComponents(worldTime);
    const targetHour = targetHourFor(target, explicitHour, u.hoursPerDay);
    const curIntoDay = (comps.hour * u.minutesPerHour + comps.minute) * u.secondsPerMinute + comps.second;
    const targetIntoDay = targetHour * u.minutesPerHour * u.secondsPerMinute;
    const delta = forwardToTimeOfDay(curIntoDay, targetIntoDay, spd);
    const targetWorldTime = worldTime + delta;
    if (doAdvance) await (game.time as any).advance(delta);
    return { delta, targetWorldTime };
  },
};

const worldTimeProvider: CalendarProvider = {
  source: "world-time",
  detect: () => true,
  getCurrent: () => ({ source: "world-time", worldTime: game.time.worldTime, display: null, components: null }),
  advance: async (dur) => {
    const seconds = Number(dur.seconds || 0);
    if (dur.years || dur.months || dur.weeks || dur.days || dur.hours || dur.minutes) {
      throw new Error("No calendar is available. Without a calendar, only 'seconds' can be advanced.");
    }
    await (game.time as any).advance(seconds);
    return seconds;
  },
  setDate: async () => {
    throw new Error("No calendar is available to set an absolute date");
  },
  advanceToTime: async () => {
    throw new Error("No calendar is available to compute a time-of-day target");
  },
};

const PROVIDERS: CalendarProvider[] = [
  seasonsStarsProvider,
  simpleCalendarProvider,
  calendariaProvider,
  foundryCoreProvider,
  worldTimeProvider,
];

function resolveProvider(): CalendarProvider {
  for (const provider of PROVIDERS) {
    if (safeCall(() => provider.detect())) return provider;
  }
  return worldTimeProvider;
}

function durationFrom(data: any): Duration {
  return {
    years: finiteField("years", data.years),
    months: finiteField("months", data.months),
    weeks: finiteField("weeks", data.weeks),
    days: finiteField("days", data.days),
    hours: finiteField("hours", data.hours),
    minutes: finiteField("minutes", data.minutes),
    seconds: finiteField("seconds", data.seconds),
  };
}

router.addHandledRoute({
  actionType: "get-time",
  handler: async (data) => {
    ModuleLogger.info(`Received get-time request:`, data);
    return { ...resolveProvider().getCurrent() };
  },
});

router.addHandledRoute({
  actionType: "advance-time",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received advance-time request:`, data);
    if (user) assertGM(user, "advance world time");

    const dur = durationFrom(data);
    if (Object.values(dur).every((v) => v === undefined || v === null)) {
      throw new Error("Supply at least one duration component (years/months/weeks/days/hours/minutes/seconds)");
    }

    const provider = resolveProvider();
    const advancedSeconds = await provider.advance(dur);

    return {
      advancedSeconds,
      ...provider.getCurrent(),
    };
  },
});

router.addHandledRoute({
  actionType: "set-time-date",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received set-time-date request:`, data);
    if (user) assertGM(user, "set the calendar date");

    const date: AbsoluteDate = {
      year: dateField("year", data.year),
      month: dateField("month", data.month, 1),
      day: dateField("day", data.day, 1),
      hour: dateField("hour", data.hour, 0),
      minute: dateField("minute", data.minute, 0),
      second: dateField("second", data.second, 0),
    };

    const provider = resolveProvider();
    await provider.setDate(date);

    return { ...provider.getCurrent() };
  },
});

router.addHandledRoute({
  actionType: "advance-time-to",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received advance-time-to request:`, data);
    const doAdvance = data.advance !== false;
    if (user && doAdvance) assertGM(user, "advance world time");

    const hour = finiteField("hour", data.hour);

    const provider = resolveProvider();
    const target = (data.target as string) || "dawn";
    const { delta, targetWorldTime } = await provider.advanceToTime(target, hour, doAdvance);

    return {
      // An explicit hour with no target is not "dawn".
      target: hour !== undefined && !data.target ? null : target,
      advanced: doAdvance,
      deltaSeconds: delta,
      targetWorldTime,
      ...provider.getCurrent(),
    };
  },
});

router.addHandledRoute({
  actionType: "set-time",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received set-time request:`, data);
    if (user) assertGM(user, "set world time");

    const time = finiteField("time", data.time);
    if (time === undefined) {
      throw new Error("'time' must be a number (world time in seconds)");
    }

    // Foundry has no direct setter.
    const delta = time - game.time.worldTime;
    await (game.time as any).advance(delta);

    return { worldTime: game.time.worldTime };
  },
});
