/**
 * The 5-field cron time a clock schedule fires on: minute, hour, day of
 * month, month, day of week (`0 9 * * 1-5`).
 *
 * Fields read the machine's local wall clock, because "9 o'clock" is the
 * operator's 9 o'clock. The standard day rule holds: when both the day of
 * month and the day of week are restricted, a day matches either. `7` in the
 * day-of-week field is Sunday, like `0`. Lists, ranges and steps are allowed;
 * names (`MON`) are not.
 *
 * Pure module: readers and writers are the callers. A slot is a minute on the
 * calendar the expression names; `slotAtOrBefore` walks the calendar back, so
 * a tick that runs late fires the most recent slot, and an expression no
 * calendar minute ever satisfies (`0 9 30 2 *`) has no slots at all.
 */
export interface CronFields {
  readonly minute: ReadonlySet<number>;
  readonly hour: ReadonlySet<number>;
  readonly dayOfMonth: ReadonlySet<number>;
  readonly month: ReadonlySet<number>;
  readonly dayOfWeek: ReadonlySet<number>;
  /** True when the day-of-month field is a plain `*`, which decides the day rule. */
  readonly everyDayOfMonth: boolean;
  /** True when the day-of-week field is a plain `*`. */
  readonly everyDayOfWeek: boolean;
}

/** The bounds of each field, in field order. */
const BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

/** One minute, as milliseconds of an instant. */
const MINUTE_MS = 60_000;
/**
 * How many local dates a slot search walks before it gives up. The sparsest
 * date a 5-field expression can name is February 29, and across a skipped
 * leap century (1900, 2100) the newest one sits eight years back.
 */
const SCAN_DAYS = 8 * 366;

/**
 * One local calendar date the search walks over, held as fields so a date
 * the expression cannot fire on is stepped by arithmetic instead of being
 * read back out of a Date at a timezone conversion each.
 */
interface CalendarDate {
  readonly y: number;
  /** The month, 0-based as Date's own field. */
  readonly m: number;
  readonly dom: number;
  /** The day of the week, 0 Sunday, as Date's own field. */
  readonly dow: number;
}

/** The calendar date of `moment`, read once where a walk starts. */
const calendarOf = (moment: Date): CalendarDate => ({
  y: moment.getFullYear(),
  m: moment.getMonth(),
  dom: moment.getDate(),
  dow: moment.getDay(),
});

/** The calendar date one before `date`. */
const dayBefore = (date: CalendarDate): CalendarDate => {
  const dow = (date.dow + 6) % 7;
  const dom = date.dom - 1;
  if (dom > 0) return { ...date, dow, dom };
  const m = date.m - 1;
  if (m < 0) return { y: date.y - 1, m: 11, dom: 31, dow };
  const lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const leap = date.y % 4 === 0 && (date.y % 100 !== 0 || date.y % 400 === 0);
  return { y: date.y, m, dom: m === 1 && leap ? 29 : (lengths[m] ?? 30), dow };
};

/** Whether `text` is a 5-field cron expression this module can fire on. */
export const isCron = (text: string): boolean => parseCron(text) !== undefined;

/**
 * Parses `text` into field sets, or undefined when it is not a cron
 * expression: not five fields, a value out of the field's range, or syntax
 * outside numbers, `*`, `,`, `-` and `/`.
 */
export const parseCron = (text: string): CronFields | undefined => {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== BOUNDS.length) return undefined;
  const fields = BOUNDS.map((bounds, index) => parseField(parts[index] ?? "", bounds));
  if (fields.some((field) => field === undefined)) return undefined;
  // Every field parsed, so the five slots hold a pair each.
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    readonly [ReadonlySet<number>, boolean],
    readonly [ReadonlySet<number>, boolean],
    readonly [ReadonlySet<number>, boolean],
    readonly [ReadonlySet<number>, boolean],
    readonly [ReadonlySet<number>, boolean],
  ];
  return {
    minute: minute[0],
    hour: hour[0],
    dayOfMonth: dayOfMonth[0],
    month: month[0],
    dayOfWeek: dayOfWeek[0],
    everyDayOfMonth: dayOfMonth[1],
    everyDayOfWeek: dayOfWeek[1],
  };
};

/**
 * Expands one field into the values it names, with whether it was a plain
 * `*`: a list of parts, each `*`, a number, a range, or any of those with a
 * step (every 5, 1-30 every 2, 10 every 2).
 */
const parseField = (
  field: string,
  bounds: readonly [number, number],
): readonly [ReadonlySet<number>, boolean] | undefined => {
  const parts = field.split(",");
  if (parts.some((part) => part === "")) return undefined;
  const values = new Set<number>();
  for (const part of parts) {
    const expanded = expandPart(part, bounds);
    if (expanded === undefined) return undefined;
    for (const one of expanded) values.add(one);
  }
  if (values.size === 0) return undefined;
  return [normalise(bounds, values), field === "*"];
};

/**
 * Expands one comma-free part of a field: a base — `*`, a number, or a range
 * — optionally with a step, every nth value from the base's first to its
 * last. A lone number's last is the field's high end, so `10/2` walks 10
 * through 58; a range's last is its own, so `10-20/2` stops at 20.
 */
const expandPart = (
  part: string,
  bounds: readonly [number, number],
): ReadonlySet<number> | undefined => {
  const [baseText = "", stepText, ...further] = part.split("/");
  if (baseText === "" || further.length > 0) return undefined;
  // Digits only: `1e1` and `+2` are not step counts.
  if (stepText !== undefined && !/^\d+$/.test(stepText)) return undefined;
  const step = stepText === undefined ? 1 : Number(stepText);
  if (!Number.isInteger(step) || step < 1) return undefined;
  const [low, high] = bounds;
  const base: ReadonlySet<number> | undefined =
    baseText === "*"
      ? full(low, high)
      : baseText.includes("-")
        ? spanOf(baseText, low, high)
        : one(baseText, low, high);
  if (base === undefined) return undefined;
  if (stepText === undefined) return base;
  const start = Math.min(...base);
  const end = baseText.includes("-") ? Math.max(...base) : high;
  const values = new Set<number>();
  for (let at = start; at <= end; at += step) values.add(at);
  return values;
};

/** The whole range `low..high`, every value. */
const full = (low: number, high: number): ReadonlySet<number> =>
  new Set(Array.from({ length: high - low + 1 }, (_, index) => low + index));

/** One number, when it is in the field's range. */
const one = (text: string, low: number, high: number): ReadonlySet<number> | undefined => {
  if (!/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isInteger(number) && number >= low && number <= high
    ? new Set([number])
    : undefined;
};

/** A range `a`-`b`, both ends in range and in order. */
const spanOf = (text: string, low: number, high: number): ReadonlySet<number> | undefined => {
  const parts = text.split("-");
  if (parts.length !== 2) return undefined;
  const from = one(parts[0] ?? "", low, high);
  const to = one(parts[1] ?? "", low, high);
  if (from === undefined || to === undefined) return undefined;
  const [start, end] = [Math.min(...from), Math.max(...to)];
  return new Set(Array.from({ length: end - start + 1 }, (_, index) => start + index));
};

/** Sunday is `0` or `7` in the day-of-week field; every other field keeps its values. */
const normalise = (
  bounds: readonly [number, number],
  values: ReadonlySet<number>,
): ReadonlySet<number> =>
  bounds[0] === 0 && bounds[1] === 7
    ? new Set([...values].map((value) => (value === 7 ? 0 : value)))
    : values;

/**
 * The latest minute at or before `at` the expression names, or undefined when
 * the expression names no minute on the calendar.
 *
 * The walk steps instants, never local fields: a local minute subtracted
 * across a spring-forward gap maps forward into the missing hour, and the
 * walk loops there without ever leaving the day. An instant step is a real
 * minute, so a local time the zone skipped is simply never visited and one
 * the zone repeated is found in both occurrences. Dates the expression
 * cannot fire on are jumped whole — landing on the previous date's 23:59,
 * which every zone's transitions leave in place — so a sparse expression
 * (February 29) costs one construction per date, not a minute per date.
 */
export const slotAtOrBefore = (expr: string, at: Date): Date | undefined => {
  const fields = parseCron(expr);
  if (fields === undefined) return undefined;
  let minute = new Date(Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS);
  let date = calendarOf(minute);
  for (let seen = 0; seen <= SCAN_DAYS; seen += 1) {
    if (fields.month.has(date.m + 1) && dayRule(fields, date.dom, date.dow)) {
      // A date the expression can hold a slot on: walk its instants, down
      // to the minute its local midnight names — the construction skips
      // forward over a zone that removes midnight, landing on the day's
      // first real minute, so the walk covers the whole date.
      const midnight = new Date(date.y, date.m, date.dom, 0, 0).getTime();
      while (minute.getTime() >= midnight) {
        if (matches(fields, minute)) return minute;
        minute = new Date(minute.getTime() - MINUTE_MS);
      }
    } else {
      // A date the expression cannot fire on: its instants cannot match, so
      // the walk jumps to 23:59 of the date before it.
      minute = new Date(date.y, date.m, date.dom - 1, 23, 59);
    }
    date = dayBefore(date);
  }
  return undefined;
};

/** Whether `at` is a minute the expression fires on. */
export const matches = (fields: CronFields, at: Date): boolean => {
  const month = at.getMonth() + 1;
  return (
    fields.minute.has(at.getMinutes()) &&
    fields.hour.has(at.getHours()) &&
    fields.month.has(month) &&
    dayRule(fields, at.getDate(), at.getDay())
  );
};

/**
 * The standard cron day rule, over the calendar fields the search holds:
 * both day fields a plain `*` is AND; either a plain `*` is the other alone;
 * both restricted is OR.
 */
const dayRule = (fields: CronFields, dom: number, dow: number): boolean => {
  const inDom = fields.dayOfMonth.has(dom);
  const inDow = fields.dayOfWeek.has(dow);
  if (fields.everyDayOfMonth && fields.everyDayOfWeek) return inDom && inDow;
  if (fields.everyDayOfMonth) return inDow;
  if (fields.everyDayOfWeek) return inDom;
  return inDom || inDow;
};
