import { describe, expect, test } from "bun:test";
import {
  calculateAvailableSlots,
  fitsInsideWorkingBlocks,
  type ExistingAppointmentInterval,
  type WorkingBlock,
} from "../src/domain/availability.ts";
import {
  expandDateRange,
  getClinicWeekday,
  parseClinicDateTime,
} from "../src/domain/time.ts";

const STANDARD_BLOCKS: WorkingBlock[] = [
  { startTime: "08:00", endTime: "12:00" },
  { startTime: "13:00", endTime: "18:00" },
];

// Wednesday 2026-12-23 in America/Sao_Paulo (-03:00)
const TEST_DATE = "2026-12-23";
const EARLY_MORNING_NOW = parseClinicDateTime("2026-12-22", "18:00");

describe("Motor determinístico de disponibilidade", () => {
  test("não oferece horários fora do expediente nem durante o almoço (12:00-13:00)", () => {
    const slots = calculateAvailableSlots({
      date: TEST_DATE,
      workingBlocks: STANDARD_BLOCKS,
      durationMin: 30,
      bufferMin: 10,
      existingAppointments: [],
      now: EARLY_MORNING_NOW,
    });

    const times = slots.map((s) => s.startsAt.slice(11, 16));

    expect(times[0]).toBe("08:00");
    expect(times[times.length - 1]).toBe("17:30");
    expect(times).not.toContain("07:30");
    expect(times).not.toContain("12:00");
    expect(times).not.toContain("12:30");
    expect(times).not.toContain("18:00");
    expect(times).toContain("11:30");
    expect(times).toContain("13:00");
  });

  test("retorna lista vazia em dia sem expediente (ex: sábado/domingo)", () => {
    // 2026-12-26 is Saturday (weekday 6)
    expect(getClinicWeekday("2026-12-26")).toBe(6);

    const slots = calculateAvailableSlots({
      date: "2026-12-26",
      workingBlocks: [],
      durationMin: 30,
      bufferMin: 10,
      existingAppointments: [],
      now: EARLY_MORNING_NOW,
    });

    expect(slots).toEqual([]);
  });

  test("não oferece horários no passado ou exatamente no instante atual", () => {
    const nowAt10 = parseClinicDateTime(TEST_DATE, "10:00");

    const slots = calculateAvailableSlots({
      date: TEST_DATE,
      workingBlocks: STANDARD_BLOCKS,
      durationMin: 30,
      bufferMin: 10,
      existingAppointments: [],
      now: nowAt10,
    });

    const times = slots.map((s) => s.startsAt.slice(11, 16));
    expect(times).not.toContain("08:00");
    expect(times).not.toContain("09:30");
    expect(times).not.toContain("10:00");
    expect(times[0]).toBe("10:30");
  });

  test("respeita duração diferente por serviço (30 min vs 50 min) sem invadir almoço ou fechamento", () => {
    const slots30 = calculateAvailableSlots({
      date: TEST_DATE,
      workingBlocks: STANDARD_BLOCKS,
      durationMin: 30,
      bufferMin: 10,
      existingAppointments: [],
      now: EARLY_MORNING_NOW,
    });

    const slots50 = calculateAvailableSlots({
      date: TEST_DATE,
      workingBlocks: STANDARD_BLOCKS,
      durationMin: 50,
      bufferMin: 10,
      existingAppointments: [],
      now: EARLY_MORNING_NOW,
    });

    const times30 = slots30.map((s) => s.startsAt.slice(11, 16));
    const times50 = slots50.map((s) => s.startsAt.slice(11, 16));

    // 11:30 + 30min = 12:00 (cabe antes do almoço), mas 11:30 + 50min = 12:20 (invade o almoço!)
    expect(times30).toContain("11:30");
    expect(times50).not.toContain("11:30");
    expect(times50).toContain("11:00");

    // 17:30 + 30min = 18:00 (cabe antes de fechar), mas 17:30 + 50min = 18:20 (passa das 18:00!)
    expect(times30).toContain("17:30");
    expect(times50).not.toContain("17:30");
    expect(times50).toContain("17:00");
  });

  test("respeita buffer entre consultas (tanto antes quanto depois de uma consulta confirmada)", () => {
    // Existing 30-min confirmed appointment at 09:00-09:30 with 10-min buffer (blocked until 09:40)
    const existing: ExistingAppointmentInterval[] = [
      {
        startsAt: parseClinicDateTime(TEST_DATE, "09:00"),
        endsAt: parseClinicDateTime(TEST_DATE, "09:30"),
        blockedEndsAt: parseClinicDateTime(TEST_DATE, "09:40"),
        status: "confirmed",
        holdExpiresAt: null,
      },
    ];

    const slots = calculateAvailableSlots({
      date: TEST_DATE,
      workingBlocks: STANDARD_BLOCKS,
      durationMin: 30,
      bufferMin: 10,
      existingAppointments: existing,
      now: EARLY_MORNING_NOW,
    });

    const times = slots.map((s) => s.startsAt.slice(11, 16));

    // 08:00-08:30 (+10m buffer -> 08:40) does NOT overlap 09:00 -> LIVRE
    expect(times).toContain("08:00");
    // 08:30-09:00 (+10m buffer -> 09:10) overlaps 09:00 -> BLOQUEADO pelo buffer!
    expect(times).not.toContain("08:30");
    // 09:00 -> BLOQUEADO (ocupado)
    expect(times).not.toContain("09:00");
    // 09:30 -> BLOQUEADO (dentro do buffer até 09:40!)
    expect(times).not.toContain("09:30");
    // 10:00 -> LIVRE
    expect(times).toContain("10:00");
  });

  test("hold ativo bloqueia horário, mas hold expirado e consulta cancelada liberam", () => {
    const now = parseClinicDateTime(TEST_DATE, "07:00");

    const existing: ExistingAppointmentInterval[] = [
      // Hold ativo (expira em 07:05 > 07:00) às 09:00
      {
        startsAt: parseClinicDateTime(TEST_DATE, "09:00"),
        endsAt: parseClinicDateTime(TEST_DATE, "09:30"),
        blockedEndsAt: parseClinicDateTime(TEST_DATE, "09:40"),
        status: "held",
        holdExpiresAt: parseClinicDateTime(TEST_DATE, "07:05"),
      },
      // Hold expirado (expirou em 06:55 <= 07:00) às 10:00
      {
        startsAt: parseClinicDateTime(TEST_DATE, "10:00"),
        endsAt: parseClinicDateTime(TEST_DATE, "10:30"),
        blockedEndsAt: parseClinicDateTime(TEST_DATE, "10:40"),
        status: "held",
        holdExpiresAt: parseClinicDateTime(TEST_DATE, "06:55"),
      },
      // Consulta cancelada às 11:00
      {
        startsAt: parseClinicDateTime(TEST_DATE, "11:00"),
        endsAt: parseClinicDateTime(TEST_DATE, "11:30"),
        blockedEndsAt: parseClinicDateTime(TEST_DATE, "11:40"),
        status: "cancelled",
        holdExpiresAt: null,
      },
    ];

    const slots = calculateAvailableSlots({
      date: TEST_DATE,
      workingBlocks: STANDARD_BLOCKS,
      durationMin: 30,
      bufferMin: 10,
      existingAppointments: existing,
      now,
    });

    const times = slots.map((s) => s.startsAt.slice(11, 16));
    expect(times).not.toContain("09:00");
    expect(times).toContain("10:00");
    expect(times).toContain("11:00");
  });

  test("fitsInsideWorkingBlocks valida corretamente almoço e expediente", () => {
    expect(
      fitsInsideWorkingBlocks(
        parseClinicDateTime(TEST_DATE, "11:30"),
        30,
        STANDARD_BLOCKS,
      ),
    ).toBe(true);
    expect(
      fitsInsideWorkingBlocks(
        parseClinicDateTime(TEST_DATE, "11:30"),
        50,
        STANDARD_BLOCKS,
      ),
    ).toBe(false);
    expect(
      fitsInsideWorkingBlocks(
        parseClinicDateTime(TEST_DATE, "12:00"),
        30,
        STANDARD_BLOCKS,
      ),
    ).toBe(false);
  });

  test("expandDateRange expande período multi-dia e bloqueia períodos inválidos ou > 7 dias", () => {
    expect(expandDateRange("2026-12-23", "2026-12-25")).toEqual([
      "2026-12-23",
      "2026-12-24",
      "2026-12-25",
    ]);
    expect(() => expandDateRange("2026-12-25", "2026-12-23")).toThrow();
    expect(() => expandDateRange("2026-12-20", "2026-12-30")).toThrow();
    expect(() => expandDateRange("2026-02-30")).toThrow();
  });
});
