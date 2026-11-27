/**
 * Schedules and quiet hours, in the person's local time.
 *
 * A schedule is a five-field cron line: minute, hour, day of month, month,
 * day of week ("30 9 * * mon-fri" is 9:30 on weekdays). Each field takes
 * `*`, a number, a range `a-b`, a step `*\/n` or `a-b/n`, and lists of
 * those. Days of the week are 0 to 7 (0 and 7 are Sunday) or sun to sat.
 * As in cron, when both day fields are restricted, either one matching is
 * enough.
 */

const DOW = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7, names: DOW },
];

function parseField(text, { name, min, max, names }) {
  const values = new Set();
  const number = (part) => {
    const named = names?.indexOf(part.toLowerCase()) ?? -1;
    if (named >= 0) return named;
    if (!/^\d+$/.test(part)) throw new Error(`"${part}" is not a ${name}`);
    const n = Number(part);
    if (n < min || n > max) throw new Error(`the ${name} should be from ${min} to ${max}, not ${n}`);
    return n;
  };
  for (const item of text.split(",")) {
    const [range, stepText] = item.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`"${item}" has a step that is not a whole number`);
    let from = min;
    let to = max;
    if (range !== "*") {
      const [a, b] = range.split("-");
      from = number(a);
      to = b === undefined ? (stepText === undefined ? from : max) : number(b);
      if (to < from) throw new Error(`"${range}" runs backwards`);
    }
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

/** Parse a cron line; throws with a plain message when it is not one. */
export function parseCron(line) {
  const parts = String(line ?? "").trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('a schedule has five fields: minute hour day month weekday, such as "30 9 * * mon-fri"');
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (sets[4].has(7)) sets[4].add(0);
  return { line: parts.join(" "), minute: sets[0], hour: sets[1], dom: sets[2], month: sets[3], dow: sets[4], domAny: parts[2] === "*", dowAny: parts[4] === "*" };
}

/** Whether a local time falls on the schedule (to the minute). */
export function cronMatches(cron, ms) {
  const d = new Date(ms);
  return cron.minute.has(d.getMinutes()) && cron.hour.has(d.getHours()) && dayMatches(cron, d);
}

function dayMatches(cron, d) {
  if (!cron.month.has(d.getMonth() + 1)) return false;
  const dom = cron.dom.has(d.getDate());
  const dow = cron.dow.has(d.getDay());
  if (cron.domAny || cron.dowAny) return (cron.domAny || dom) && (cron.dowAny || dow);
  return dom || dow;
}

/**
 * The latest time at or before `now` the schedule fell on, after
 * `after` (exclusive); null when there was none in the last eight days.
 * Only the latest counts: a computer that was off for a week runs a daily
 * job once, not seven times.
 */
export function lastOccurrence(cron, now, after = -Infinity) {
  const start = new Date(now);
  start.setSeconds(0, 0);
  const floor = Math.max(after, now - 8 * 86_400_000);
  // Whole days and hours that cannot match are skipped, so a week back is a few hundred steps.
  for (let t = start.getTime(); t > floor;) {
    const d = new Date(t);
    if (!dayMatches(cron, d)) {
      d.setHours(0, 0, 0, 0);
      t = d.getTime() - 60_000;
    } else if (!cron.hour.has(d.getHours())) {
      d.setMinutes(0, 0, 0);
      t = d.getTime() - 60_000;
    } else if (!cron.minute.has(d.getMinutes())) t -= 60_000;
    else return t;
  }
  return null;
}

/** The next time after `now` the schedule falls on, within eight days, or null. */
export function nextOccurrence(cron, now) {
  const start = new Date(now);
  start.setSeconds(0, 0);
  const end = now + 8 * 86_400_000;
  for (let t = start.getTime() + 60_000; t < end;) {
    const d = new Date(t);
    if (!dayMatches(cron, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      t = d.getTime();
    } else if (!cron.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      t = d.getTime();
    } else if (!cron.minute.has(d.getMinutes())) t += 60_000;
    else return t;
  }
  return null;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "22:00-07:00" → { from, to } in minutes after midnight; throws when it is not a range. */
export function parseQuiet(text) {
  const [a, b, extra] = String(text ?? "").split("-").map((s) => s.trim());
  const ma = HHMM.exec(a ?? "");
  const mb = HHMM.exec(b ?? "");
  if (!ma || !mb || extra !== undefined) throw new Error('quiet hours look like "22:00-07:00", in 24-hour local time');
  const from = Number(ma[1]) * 60 + Number(ma[2]);
  const to = Number(mb[1]) * 60 + Number(mb[2]);
  if (from === to) throw new Error("quiet hours should start and end at different times");
  return { text: `${a}-${b}`, from, to };
}

/** Whether a local time is inside quiet hours; a range may cross midnight. */
export function inQuiet(quiet, ms) {
  if (!quiet) return false;
  const d = new Date(ms);
  const m = d.getHours() * 60 + d.getMinutes();
  return quiet.from < quiet.to ? m >= quiet.from && m < quiet.to : m >= quiet.from || m < quiet.to;
}

/** When quiet hours that hold `ms` end, as a time. */
export function quietEnds(quiet, ms) {
  const d = new Date(ms);
  d.setHours(Math.floor(quiet.to / 60), quiet.to % 60, 0, 0);
  if (d.getTime() <= ms) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** The local date of a time, as YYYY-MM-DD. */
export function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Local midnight at the start of the day `ms` falls in. */
export function dayStart(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
