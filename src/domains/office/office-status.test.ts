import { describe, expect, it } from "vitest";

import type { MissionAssignmentRecord, MissionV2 } from "@/core/mission-engine/v2/mission";

import {
  deriveDeskStatus,
  missionsWaitingForOwner,
  type OfficeStatusInput,
} from "./office-status";

function assignment(
  roleId: string,
  status: MissionAssignmentRecord["status"],
): MissionAssignmentRecord {
  return {
    assignmentId: `${roleId}-1`,
    decisionId: "d-1",
    roleId,
    status,
    objective: "Opdracht",
    successCriteria: [],
    createdAt: "2026-12-29T10:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
  };
}

function mission(
  status: MissionV2["status"],
  assignments: MissionAssignmentRecord[] = [],
): MissionV2 {
  // Alleen de velden die de statusafleiding leest.
  return { missionId: status, status, assignments, successCriteria: [] } as unknown as MissionV2;
}

function input(current: MissionV2 | null, extra: Partial<OfficeStatusInput> = {}): OfficeStatusInput {
  return {
    mission: current,
    missions: current ? [current] : [],
    loading: false,
    busy: false,
    ...extra,
  };
}

describe("deriveDeskStatus", () => {
  it("toont niet-gebouwde medewerkers altijd als vacant, ook tijdens een lopende missie", () => {
    for (const desk of ["calculator", "finance", "planner"] as const) {
      expect(deriveDeskStatus(desk, input(mission("ACTIVE"))).lamp).toBe("VACANT");
    }
  });

  it("laat de Director aandacht vragen voor élke wachtende missie, niet alleen de gekozen", () => {
    const status = deriveDeskStatus(
      "director",
      input(mission("COMPLETED"), {
        missions: [mission("WAITING_FOR_OWNER"), mission("WAITING_FOR_APPROVAL")],
        busy: true,
      }),
    );

    expect(status).toEqual({ lamp: "AANDACHT", text: "2 missies wachten op jou" });
  });

  it("toont de Director bezig bij een lopende missie en in rust zonder", () => {
    expect(deriveDeskStatus("director", input(mission("ACTIVE"))).lamp).toBe("BEZIG");
    expect(deriveDeskStatus("director", input(mission("COMPLETED"))).lamp).toBe("RUST");
    expect(deriveDeskStatus("director", input(null)).lamp).toBe("RUST");
  });

  it("volgt voor Builder en QA de laatste toewijzing", () => {
    const current = mission("WAITING_FOR_ROLE", [
      assignment("builder", "COMPLETED"),
      assignment("qa", "ACTIVE"),
    ]);

    expect(deriveDeskStatus("builder", input(current)).lamp).toBe("KLAAR");
    expect(deriveDeskStatus("qa", input(current)).lamp).toBe("BEZIG");
  });

  it("laat niemand doorwerken aan een geannuleerde missie", () => {
    const current = mission("CANCELLED", [assignment("builder", "ACTIVE")]);

    expect(deriveDeskStatus("builder", input(current)).lamp).toBe("RUST");
  });

  it("beweert niets zolang de missies nog laden", () => {
    expect(deriveDeskStatus("director", input(null, { loading: true })).text).toBe(
      "Status wordt geladen",
    );
  });
});

describe("missionsWaitingForOwner", () => {
  it("telt vragen en goedkeuringen", () => {
    expect(
      missionsWaitingForOwner([
        mission("WAITING_FOR_OWNER"),
        mission("ACTIVE"),
        mission("WAITING_FOR_APPROVAL"),
      ]),
    ).toHaveLength(2);
  });
});
