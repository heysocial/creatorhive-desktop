/*
  A student's gender, date of birth and ethnicity (creatorhive-app
  docs/affiliate-job-board-v2.md §4, docs/date-of-birth.md): the same options
  as an affiliate campaign's "Creator wanted". Asked in the welcome step,
  editable in Settings → Account → Profile, only when GET /api/profile says
  `askProfileFields` (Academy, Weekend Starter, Challenger students). The
  server works the age range out of the date of birth; others only see the range.
*/

export type Gender = "female" | "male" | "unspecified";
/** Students asked for the three fields (`askProfileFields`): Female or Male. */
export const GENDERS: { value: Gender; label: string }[] = [
  { value: "female", label: "Female" },
  { value: "male", label: "Male" },
];
/** Everyone else keeps the choice they had. */
export const GENDERS_WITH_UNSPECIFIED: { value: Gender; label: string }[] = [...GENDERS, { value: "unspecified", label: "Prefer not to say" }];

/** "25–34": stored with a hyphen, shown with an en dash. */
export const ageLabel = (range: string) => range.replace("-", "–");

export const BIRTH_DATE_HINT = "Only your age range is shown to others.";

/** Today as "YYYY-MM-DD" on this Mac's calendar: the date field's latest day. */
export function todayDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The age range a date of birth gives, as the server works it out (18-24,
 * 25-34, 35-44, 45-54, 55+), only to show it under the field. Null for a date
 * that isn't real, is in the future, is older than 120 or under 18: the server
 * decides those and says why.
 */
export function ageRangeOf(birthDate: string | null | undefined, now = new Date()): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate ?? "");
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  if (birthDate! > todayDate(now)) return null;
  const month = now.getMonth() + 1;
  const age = now.getFullYear() - y - (month < mo || (month === mo && now.getDate() < d) ? 1 : 0);
  if (age < 18 || age > 120) return null;
  return age < 25 ? "18-24" : age < 35 ? "25-34" : age < 45 ? "35-44" : age < 55 ? "45-54" : "55+";
}

export const ETHNICITIES = ["White", "Black", "Hispanic", "East Asian", "South Asian", "Middle Eastern"] as const;

/** One or more ethnicities, toggled. */
export function toggleEthnicity(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}
