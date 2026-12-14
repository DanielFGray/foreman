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

/** How far back a slot search walks before it gives up: one leap year of minutes. */
export const CRON_SCAN_MINUTES = 366 * 24 * 60;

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
 */
export const slotAtOrBefore = (expr: string, at: Date): Date | undefined => {
  const fields = parseCron(expr);
  if (fields === undefined) return undefined;
  const minute = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
  for (let step = 0; step < CRON_SCAN_MINUTES; step += 1) {
    if (matches(fields, minute)) return minute;
    minute.setMinutes(minute.getMinutes() - 1);
  }
  return undefined;
};

/** Whether `at` is a minute the expression fires on. */
export const matches = (fields: CronFields, at: Date): boolean =>
  fields.minute.has(at.getMinutes()) &&
  fields.hour.has(at.getHours()) &&
  fields.month.has(at.getMonth() + 1) &&
  dayMatches(fields, at);

/**
 * The standard cron day rule: both day fields a plain `*` is AND; either a
 * plain `*` is the other alone; both restricted is OR.
 */
const dayMatches = (fields: CronFields, at: Date): boolean => {
  const dom = fields.dayOfMonth.has(at.getDate());
  const dow = fields.dayOfWeek.has(at.getDay());
  if (fields.everyDayOfMonth && fields.everyDayOfWeek) return dom && dow;
  if (fields.everyDayOfMonth) return dow;
  if (fields.everyDayOfWeek) return dom;
  return dom || dow;
};
