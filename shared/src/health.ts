/** Health: the words the app shows for stored values, and how a result is judged. Server and web read the same. */
import { addDays, toUtc } from './dates.ts';

export const BIOMARKER_CATEGORIES = {
  lipids: 'Lipids',
  hematology: 'Blood counts',
  metabolic: 'Metabolic',
  thyroid: 'Thyroid',
  hormones: 'Hormones',
  vitamins_minerals: 'Vitamins and minerals',
  liver: 'Liver',
  kidney: 'Kidney',
  electrolytes: 'Electrolytes',
  inflammation: 'Inflammation',
  cardiovascular: 'Heart',
  cancer_screening: 'Cancer screening',
  immune: 'Immune',
  toxins: 'Toxins',
  body_composition: 'Body composition',
  cardiorespiratory: 'Fitness',
  activity: 'Activity',
  sleep: 'Sleep',
  recovery: 'Recovery',
  vitals: 'Vitals',
  other: 'Other',
} as const;
export const BIOMARKER_DOMAINS = {
  blood: 'Blood',
  urine: 'Urine',
  vital_sign: 'Vital sign',
  body_composition: 'Body composition',
  fitness: 'Fitness',
  saliva: 'Saliva',
  stool: 'Stool',
  imaging: 'Imaging',
  genetic: 'Genetic',
  other: 'Other',
} as const;
/** What a tracker, a scale or a cuff measures: Fitness's Activity and Body tabs. Every other domain is blood work's. */
export const FITNESS_DOMAINS = ['fitness', 'vital_sign', 'body_composition'] as const;
export const isFitness = (domain: string): boolean => (FITNESS_DOMAINS as readonly string[]).includes(domain);
/** The tab a marker is on: Activity and Body are on Fitness, blood work on Healthcare. */
export const markerTab = (domain: string): 'body' | 'activity' | 'blood' =>
  domain === 'body_composition' ? 'body' : isFitness(domain) ? 'activity' : 'blood';

/** What a scale measures, by the key the catalogue gives it, with the name it has there. */
export const BODY_MEASURES = {
  weight: 'Body Weight',
  'body-fat-percent': 'Body Fat Percentage',
  'fat-mass': 'Fat Mass',
  'muscle-mass': 'Muscle Mass',
  'bone-mass': 'Bone Mass',
  'body-water': 'Body Water',
  'visceral-fat-index': 'Visceral Fat Index',
  'basal-metabolic-rate': 'Basal Metabolic Rate',
  'metabolic-age': 'Metabolic Age',
} as const;
/** Which of those a marker is, or its own key: one a household added by hand is known by its name, as a tracker knows it. */
export function bodyMeasure(m: { key: string; name: string }): string {
  if (Object.hasOwn(BODY_MEASURES, m.key)) return m.key;
  const name = m.name.toLowerCase();
  return Object.entries(BODY_MEASURES).find(([, n]) => n.toLowerCase() === name)?.[0] ?? m.key;
}

/**
 * Whether two units are the same but for how they are written: "mg/dl" is "mg/dL", and a micro sign is a mu. A value
 * with no unit is taken to be in its marker's.
 */
export function sameUnit(a: string | null | undefined, b: string | null | undefined): boolean {
  return !a || !b || a === b || plainUnit(a) === plainUnit(b);
}
const SPELLINGS: Record<string, string> = {
  lbs: 'lb',
  pound: 'lb',
  pounds: 'lb',
  kgs: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  '\u00b0c': 'c',
  '\u00b0f': 'f',
  hours: 'h',
  hour: 'h',
  hrs: 'h',
  hr: 'h',
  minutes: 'min',
  minute: 'min',
  mins: 'min',
  percent: '%',
  sec: 's',
  secs: 's',
  second: 's',
  seconds: 's',
};
/** A unit as it is compared: "LBS" and "lb" are one. */
export function plainUnit(unit: string): string {
  const u = unit
    .toLowerCase()
    .replace(/\s/g, '')
    .replace(/[\u00b5\u03bc]/g, 'u')
    .replace(/^mcg/, 'ug')
    .replace(/\/mcl$/, '/ul')
    // Of an enzyme. Per mL they can be a test's own units, which are no international ones.
    .replace(/^iu\/l$/, 'u/l')
    .replace(/\u00b2/g, '2')
    // Thousands, as a blood count is written: K/uL, 10^3/uL, 10*3/uL, x10E3/uL.
    .replace(/^(x?10[*^e]?3|\u00d710[*^]?3|x?10\u00b3)\//, 'k/');
  return SPELLINGS[u] ?? u;
}
const rounded = (v: number, places = 100) => Math.round(v * places) / places;
/** How a value goes from one unit to another. Each has its way back, for a household that changes its mind. */
const TURNS: Record<string, (v: number) => number> = {
  'c f': (v) => rounded((v * 9) / 5 + 32),
  'f c': (v) => rounded(((v - 32) * 5) / 9),
  'lb kg': (v) => rounded(v / 2.20462),
  // As a scale shows it.
  'kg lb': (v) => rounded(v * 2.20462, 10),
  'min h': (v) => rounded(v / 60),
  'h min': (v) => rounded(v * 60),
  's min': (v) => rounded(v / 60),
  'min s': (v) => rounded(v * 60),
  's h': (v) => rounded(v / 3600),
  'h s': (v) => rounded(v * 3600),
  'kcal kj': (v) => rounded(v * 4.184),
  'kj kcal': (v) => rounded(v / 4.184),
};
/** A value in another unit, such as the one the household keeps a marker in; null when there's no way. */
export function inUnit(value: number, from: string | null, to: string | null): number | null {
  if (!from || !to || sameUnit(from, to)) return value;
  return TURNS[`${plainUnit(from)} ${plainUnit(to)}`]?.(value) ?? null;
}
/** A value in the unit asked for, or as it was in its own where there's no way, and which of the two it is in. */
export function inUnitOrOwn<U extends string | null>(value: number, own: U, to: string | null) {
  const turned = inUnit(value, own, to);
  return turned === null ? { value, unit: own } : { value: turned, unit: to || own };
}
/**
 * A result's value in the unit its marker has now, which the household may have changed since; null when there's no way.
 * One converted before goes by the unit it was converted to, else by the one it was printed in.
 */
export function resultIn(
  r: { value: number | null; unit: string | null; valueCanonical: number | null; canonicalUnit: string | null },
  to: string | null,
): number | null {
  // As printed, where that is what is asked for: what it was converted to is rounded.
  if (r.value !== null && r.unit && to && sameUnit(r.unit, to)) return r.value;
  const converted = r.valueCanonical === null ? null : inUnit(r.valueCanonical, r.canonicalUnit, to);
  return (
    converted ??
    (r.value === null ? null : inUnit(r.value, r.unit || (r.valueCanonical === null ? null : r.canonicalUnit), to))
  );
}

/** A marker's value on a day. */
export interface DayValue {
  on: string;
  value: number;
}
export const average = (v: number[]): number => v.reduce((s, x) => s + x, 0) / v.length;
/** The average of each week that has any day, on its Monday. The days come in order. */
export const byWeek = (days: readonly DayValue[]): DayValue[] =>
  [...Map.groupBy(days, (d) => addDays(d.on, -((toUtc(d.on).getUTCDay() + 6) % 7)))].map(([on, week]) => ({
    on,
    value: average(week.map((d) => d.value)),
  }));

export const DIRECTIONS = {
  in_range: 'In a range',
  lower_is_better: 'Lower is better',
  higher_is_better: 'Higher is better',
} as const;

export const PROVIDER_KINDS = {
  performing_lab: 'Lab',
  physician: 'Physician',
  clinic: 'Practice',
  program: 'Program',
  device: 'Device',
  self: 'Self',
} as const;
export const SOURCE_TYPES = {
  clinical_lab: 'Clinical lab',
  direct_to_consumer: 'Direct to consumer',
  home_kit: 'Home kit',
  in_office: 'In office',
  device: 'Device',
  self_reported: 'Self-reported',
} as const;
export const SPECIMEN_TYPES = ['whole_blood', 'serum', 'plasma', 'urine', 'saliva', 'stool', 'tissue', 'none'] as const;
export const MEDICATION_KINDS = {
  prescription: 'Prescription',
  otc: 'Over the counter',
  supplement: 'Supplement',
  vaccine: 'Vaccine',
  device: 'Device',
  other: 'Other',
} as const;
export const ROUTES = [
  'oral',
  'sublingual',
  'topical',
  'injection',
  'inhaled',
  'nasal',
  'ophthalmic',
  'otic',
  'rectal',
  'transdermal',
  'other',
] as const;
export const COURSE_STATUSES = {
  active: 'Taking',
  planned: 'Planned',
  paused: 'Paused',
  completed: 'Finished',
  superseded: 'Dose changed',
  stopped: 'Stopped',
} as const;
export const NOTE_TYPES = {
  observation: 'Observation',
  symptom: 'Symptom',
  side_effect: 'Side effect',
  question_for_doctor: 'Question for the doctor',
  answer_from_doctor: 'Answer from the doctor',
  decision: 'Decision',
  adherence: 'Adherence',
  lifestyle_change: 'Lifestyle change',
  source_excerpt: 'From a document',
  reminder: 'Reminder',
  other: 'Other',
} as const;
/** What a note on a contact is. */
export const CONTACT_NOTE_TYPES = {
  general: 'General',
  interaction: 'Interaction',
  gift_idea: 'Gift idea',
  follow_up: 'Follow-up',
  other: 'Other',
} as const;
export const NOTE_STATUSES = {
  open: 'Open',
  answered: 'Answered',
  resolved: 'Resolved',
  archived: 'Archived',
} as const;
export const CONDITION_STATUSES = {
  active: 'Active',
  managed: 'Managed',
  watching: 'Watching',
  resolved: 'Resolved',
} as const;
export const HEALTH_DOCUMENT_TYPES = {
  lab_report: 'Lab report',
  eye_exam: 'Eye exam',
  medication_label: 'Medication label',
  imaging: 'Imaging',
  visit_summary: 'Visit summary',
  insurance: 'Insurance',
  other: 'Other',
} as const;
export const INSURANCE_KINDS = {
  medical: 'Medical',
  dental: 'Dental',
  vision: 'Vision',
  prescription: 'Prescription',
  other: 'Other',
} as const;
export const RX_TYPES = {
  spectacles: 'Glasses',
  contact_lens: 'Contact lenses',
  reading: 'Reading',
  computer: 'Computer',
  safety: 'Safety',
  other: 'Other',
} as const;

export const VISIT_KINDS = {
  checkup: 'Checkup',
  sick: 'Sick visit',
  specialist: 'Specialist',
  dental: 'Dental',
  eye: 'Eye exam',
  urgent_care: 'Urgent care',
  emergency: 'Emergency',
  telehealth: 'Telehealth',
  procedure: 'Procedure',
  vaccination: 'Vaccination',
  therapy: 'Therapy',
  other: 'Other',
} as const;
export const VISIT_STATUSES = {
  planned: 'Planned',
  done: 'Done',
  cancelled: 'Cancelled',
  missed: 'Missed',
} as const;
export const CARE_ROLES = {
  primary_care: 'Primary care',
  dentist: 'Dentist',
  eye_care: 'Eye care',
  specialist: 'Specialist',
  therapist: 'Therapist',
  pharmacy: 'Pharmacy',
  other: 'Other',
} as const;

export interface Range {
  low: number | null;
  high: number | null;
}
/** Where a result sits: in the optimal range, in the lab's range only, or outside it. Unknown when nothing says. */
export type ResultStatus = 'optimal' | 'in_range' | 'out_of_range' | 'unknown';

const inside = (v: number, r: Range): boolean => (r.low === null || v >= r.low) && (r.high === null || v <= r.high);
const hasRange = (r: Range | null | undefined): r is Range => !!r && (r.low !== null || r.high !== null);

/**
 * Judges a value against the ranges in force, in the order that wins: the person's target, the catalogue's optimal
 * range, then the lab's own range (or the catalogue's usual one when the report printed none). A bounded value such as
 * "<0.2" is only judged when every value it could be falls the same way.
 */
export function judge(
  value: number | null,
  comparator: 'lt' | 'lte' | 'gt' | 'gte' | 'eq' | null,
  ranges: { target?: Range | null; optimal?: Range | null; lab?: Range | null; conventional?: Range | null },
): { status: ResultStatus; inLab: boolean | null; inOptimal: boolean | null } {
  const lab = hasRange(ranges.lab) ? ranges.lab : hasRange(ranges.conventional) ? ranges.conventional : null;
  const optimal = hasRange(ranges.target) ? ranges.target : hasRange(ranges.optimal) ? ranges.optimal : null;
  const test = (r: Range | null): boolean | null => {
    if (value === null || !r) return null;
    if (!comparator || comparator === 'eq') return inside(value, r);
    // "<0.2" is every value below 0.2: inside only if the range's low is open or below all of them, and its high covers 0.2.
    const below = comparator === 'lt' || comparator === 'lte';
    if (below)
      return r.low === null && (r.high === null || value <= r.high)
        ? true
        : r.low !== null && value <= r.low
          ? false
          : null;
    return r.high === null && (r.low === null || value >= r.low)
      ? true
      : r.high !== null && value >= r.high
        ? false
        : null;
  };
  const inLab = test(lab),
    inOptimal = test(optimal);
  const status: ResultStatus =
    inLab === false || (inLab === null && inOptimal === false && !lab)
      ? 'out_of_range'
      : inOptimal === true
        ? 'optimal'
        : inLab === true
          ? 'in_range'
          : inOptimal === false
            ? 'in_range'
            : 'unknown';
  return { status, inLab, inOptimal };
}

/** How a range reads: "80–100", "under 100", "over 40". */
export function rangeText(r: Range | null | undefined): string {
  if (!r || (r.low === null && r.high === null)) return '';
  if (r.low !== null && r.high !== null) return `${r.low}–${r.high}`;
  return r.high !== null ? `under ${r.high}` : `over ${r.low}`;
}
