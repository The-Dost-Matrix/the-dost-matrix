import type { MissionV2 } from "@/core/mission-engine/v2/mission";
import {
  deriveMissionPhases,
  type MissionPhaseState,
} from "@/core/mission-engine/v2/mission-progress";

/**
 * De lampjes boven de bureaus in het kantoor.
 *
 * In de tekening staan geschilderde lampjes die altijd branden. Die worden op
 * het scherm afgedekt door naambordjes met de toestand die hier uit de echte
 * missies wordt afgeleid. Een medewerker die nog niet gebouwd is, staat er
 * als "nog niet in dienst" — nooit als beschikbaar.
 */

export type DeskId = "director" | "calculator" | "builder" | "finance" | "planner" | "qa";

export type LampState = "RUST" | "BEZIG" | "KLAAR" | "AANDACHT" | "VACANT";

export interface DeskStatus {
  lamp: LampState;
  text: string;
}

export interface OfficeStatusInput {
  mission: MissionV2 | null;
  missions: MissionV2[];
  loading: boolean;
  /** Er loopt nu een aanroep vanuit dit scherm (volgende stap, mergen, ...). */
  busy: boolean;
}

const RUNNING: MissionV2["status"][] = ["ACTIVE", "WAITING_FOR_ROLE", "REPLANNING"];
const ENDED: MissionV2["status"][] = ["FAILED", "CANCELLED"];

const PHASE_LAMP: Record<MissionPhaseState, LampState> = {
  WACHT: "RUST",
  BEZIG: "BEZIG",
  KLAAR: "KLAAR",
  AANDACHT: "AANDACHT",
};

/** Missies die stilstaan tot de eigenaar iets doet. */
export function missionsWaitingForOwner(missions: MissionV2[]): MissionV2[] {
  return missions.filter(
    (item) => item.status === "WAITING_FOR_OWNER" || item.status === "WAITING_FOR_APPROVAL",
  );
}

function directorStatus(input: OfficeStatusInput): DeskStatus {
  const waiting = missionsWaitingForOwner(input.missions).length;

  if (waiting > 0) {
    return {
      lamp: "AANDACHT",
      text: waiting === 1 ? "1 missie wacht op jou" : `${waiting} missies wachten op jou`,
    };
  }

  if (input.busy) return { lamp: "BEZIG", text: "Is nu bezig" };

  const running = input.missions.filter((item) => RUNNING.includes(item.status)).length;

  if (running > 0) {
    return {
      lamp: "BEZIG",
      text: running === 1 ? "1 lopende missie" : `${running} lopende missies`,
    };
  }

  return { lamp: "RUST", text: "Geen lopende missie" };
}

function rolePhaseStatus(mission: MissionV2 | null, phaseId: "builder" | "qa"): DeskStatus {
  if (!mission) return { lamp: "RUST", text: "Geen missie gekozen" };

  // Een geannuleerde of mislukte missie kan nog een toewijzing op ACTIVE
  // hebben staan; daar wordt niet meer aan gewerkt.
  if (ENDED.includes(mission.status)) return { lamp: "RUST", text: "Missie is beëindigd" };

  const phase = deriveMissionPhases(mission).find((item) => item.id === phaseId);

  return phase
    ? { lamp: PHASE_LAMP[phase.state], text: phase.detail }
    : { lamp: "RUST", text: "Nog niet ingezet." };
}

export function deriveDeskStatus(desk: DeskId, input: OfficeStatusInput): DeskStatus {
  if (desk === "calculator" || desk === "finance" || desk === "planner") {
    return { lamp: "VACANT", text: "Nog niet in dienst" };
  }

  if (input.loading) return { lamp: "RUST", text: "Status wordt geladen" };

  if (desk === "director") return directorStatus(input);

  return rolePhaseStatus(input.mission, desk);
}
