import { ValidationError } from "./errors.ts";

export const CLINIC_TIMEZONE = "America/Sao_Paulo";
// Brazil has not observed DST since 2019; America/Sao_Paulo is fixed at UTC-03:00.
export const CLINIC_UTC_OFFSET = "-03:00";

const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_REGEX = /^(\d{2}):(\d{2})$/;

export function isValidDateString(dateStr: string): boolean {
  const match = DATE_REGEX.exec(dateStr);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function isValidTimeString(timeStr: string): boolean {
  const match = TIME_REGEX.exec(timeStr);
  if (!match) {
    return false;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

/**
 * Parses a clinic-local date ("YYYY-MM-DD") and time ("HH:MM") into a UTC Date
 * anchored at America/Sao_Paulo (-03:00).
 */
export function parseClinicDateTime(dateStr: string, timeStr: string): Date {
  if (!isValidDateString(dateStr)) {
    throw new ValidationError(`Data inválida: "${dateStr}". Use o formato YYYY-MM-DD.`);
  }
  if (!isValidTimeString(timeStr)) {
    throw new ValidationError(`Horário inválido: "${timeStr}". Use o formato HH:MM.`);
  }
  return new Date(`${dateStr}T${timeStr}:00${CLINIC_UTC_OFFSET}`);
}

/** Returns weekday (0 = Sunday .. 6 = Saturday) for a clinic-local YYYY-MM-DD date. */
export function getClinicWeekday(dateStr: string): number {
  if (!isValidDateString(dateStr)) {
    throw new ValidationError(`Data inválida: "${dateStr}". Use o formato YYYY-MM-DD.`);
  }
  // Noon UTC avoids any boundary edge cases while extracting the calendar weekday.
  const [year, month, day] = dateStr.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay();
}

export function addDaysToDateString(dateStr: string, days: number): string {
  if (!isValidDateString(dateStr)) {
    throw new ValidationError(`Data inválida: "${dateStr}". Use o formato YYYY-MM-DD.`);
  }
  const [year, month, day] = dateStr.split("-").map(Number) as [number, number, number];
  const d = new Date(Date.UTC(year, month - 1, day + days, 12, 0, 0));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

export function expandDateRange(
  startDate: string,
  endDate?: string,
  maxDays = 7,
): string[] {
  if (!isValidDateString(startDate)) {
    throw new ValidationError(`Data inicial inválida: "${startDate}". Use YYYY-MM-DD.`);
  }

  const effectiveEnd = endDate ?? startDate;
  if (!isValidDateString(effectiveEnd)) {
    throw new ValidationError(`Data final inválida: "${effectiveEnd}". Use YYYY-MM-DD.`);
  }

  if (effectiveEnd < startDate) {
    throw new ValidationError("A data final não pode ser anterior à data inicial.");
  }

  const dates: string[] = [];
  let cursor = startDate;
  while (cursor <= effectiveEnd) {
    dates.push(cursor);
    if (dates.length > maxDays) {
      throw new ValidationError(
        `O período máximo de consulta é de ${maxDays} dias.`,
      );
    }
    cursor = addDaysToDateString(cursor, 1);
  }

  return dates;
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

/** Extracts YYYY-MM-DD in America/Sao_Paulo from any Date instance. */
export function toClinicDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CLINIC_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((p) => p.type === "year")?.value ?? "0000";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/** Formats a Date as ISO 8601 with America/Sao_Paulo offset (e.g., 2026-12-23T09:00:00-03:00). */
export function formatClinicIso(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CLINIC_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "00";

  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}:${get("second")}${CLINIC_UTC_OFFSET}`;
}

/** Formats a Date in natural pt-BR clinic time (e.g., "23/12/2026 às 09:00"). */
export function formatClinicDisplay(date: Date): string {
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: CLINIC_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "00";

  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("day")}/${get("month")}/${get("year")} às ${hour}:${get("minute")}`;
}
