"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { OfficeDrawer } from "@/components/office/office-drawer";
import { DirectorChat } from "@/components/workspace/director-chat";
import { MissionCreatePanel } from "@/components/workspace/mission-engine/mission-create-panel";
import { MissionExecutionPanel } from "@/components/workspace/mission-engine/mission-execution-panel";
import { RecentMissionsPanel } from "@/components/workspace/mission-engine/recent-missions-panel";
import { MissionProgressPanel } from "@/components/workspace/mission-progress-panel";
import { deriveMissionPhases, type MissionPhaseState } from "@/core/mission-engine/v2/mission-progress";
import { useMissionEngine } from "@/domains/missions/mission-engine-store";
import { missionStatusLabel } from "@/domains/missions/mission-labels";
import { deriveDeskStatus, type DeskId, type LampState } from "@/domains/office/office-status";

import "@/components/office/office.css";

/**
 * Het Old English-kantoor.
 *
 * Elke klikplek opent een bestaand paneel; de panelen zelf zijn dezelfde
 * componenten als in het klassieke Command Center. Een medewerker toevoegen
 * betekent: zijn status in office-status.ts, en hier zijn bureau naar een
 * paneel laten wijzen.
 */

type DrawerId = "chat" | "council" | "create" | "missions" | "progress" | "vacant";

interface Desk {
  id: DeskId;
  name: string;
  task: string;
  drawer: DrawerId;
}

const DESKS: Desk[] = [
  { id: "director", name: "Director", task: "Overleg en besluiten", drawer: "chat" },
  { id: "calculator", name: "Calculator", task: "Calculatie en offertes", drawer: "vacant" },
  { id: "builder", name: "Builder", task: "Nieuwe missie opdragen", drawer: "create" },
  { id: "finance", name: "Finance", task: "Financiën en debiteuren", drawer: "vacant" },
  { id: "planner", name: "Planner", task: "Planning en uren", drawer: "vacant" },
  { id: "qa", name: "QA", task: "Controle en succescriteria", drawer: "progress" },
];

const LAMP_ICON: Record<LampState, string> = {
  RUST: "○",
  BEZIG: "◐",
  KLAAR: "✓",
  AANDACHT: "!",
  VACANT: "–",
};

const PHASE_ICON: Record<MissionPhaseState, string> = {
  WACHT: "○",
  BEZIG: "◐",
  KLAAR: "●",
  AANDACHT: "!",
};

export function OfficeRoom() {
  const { mission, missions, loadingMissions, busy, error } = useMissionEngine();

  const [drawer, setDrawer] = useState<DrawerId | null>(null);
  const [vacantDesk, setVacantDesk] = useState<Desk>(DESKS[1]);
  const [showHints, setShowHints] = useState(false);

  const close = useCallback(() => setDrawer(null), []);

  useEffect(() => {
    if (!drawer) return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [close, drawer]);

  function openDesk(desk: Desk) {
    if (desk.drawer === "vacant") setVacantDesk(desk);
    setDrawer(desk.drawer);
  }

  const statusInput = { mission, missions, loading: loadingMissions, busy: busy !== null };
  const desks = DESKS.map((desk) => ({ ...desk, status: deriveDeskStatus(desk.id, statusInput) }));

  return (
    <div className="office">
      <div className="office-stage" inert={drawer !== null}>
        <div className="office-view">
          <div className={showHints ? "office-room office-room--hints" : "office-room"}>
            <Image
              alt="Het Old English-kantoor van The Dost Matrix, met zes bureaus rond de vergadertafel"
              className="office-art"
              fill
              priority
              sizes="(max-width: 900px) 100vw, 90vw"
              src="/office/kantoor.webp"
            />

            {desks.map((desk) => (
              <button
                aria-label={`${desk.name}: ${desk.task}. ${desk.status.text}`}
                className={`office-spot office-spot--${desk.id}`}
                key={desk.id}
                onClick={() => openDesk(desk)}
                type="button"
              >
                <span className="office-spot-hint">
                  <b>{desk.task}</b>
                  {desk.status.text}
                </span>
              </button>
            ))}

            {desks.map((desk) => (
              <span
                aria-hidden="true"
                className={`office-plate office-plate--${desk.id} office-lamp--${desk.status.lamp.toLowerCase()}`}
                key={desk.id}
              >
                <i>{LAMP_ICON[desk.status.lamp]}</i>
                {desk.name}
              </span>
            ))}

            <button
              aria-label="Missiebord: uitvoering en alle recente missies"
              className="office-screen"
              onClick={() => setDrawer("missions")}
              type="button"
            >
              {loadingMissions ? (
                <span className="office-screen-title">Missies worden geladen...</span>
              ) : !mission ? (
                <span className="office-screen-title">
                  {error ? "Missies niet beschikbaar" : "Nog geen missie"}
                </span>
              ) : (
                <>
                  <span className="office-screen-status">{missionStatusLabel(mission.status)}</span>
                  <span className="office-screen-title">{mission.title}</span>
                  <span className="office-screen-phases">
                    {deriveMissionPhases(mission).map((phase) => (
                      <span
                        className={`office-phase office-phase--${phase.state.toLowerCase()}`}
                        key={phase.id}
                      >
                        <i aria-hidden="true">{PHASE_ICON[phase.state]}</i>
                        {phase.label}
                      </span>
                    ))}
                  </span>
                </>
              )}
            </button>

            <button
              aria-label="Vergadertafel: vraag de Raad"
              className="office-spot office-spot--table"
              onClick={() => setDrawer("council")}
              type="button"
            >
              <span className="office-spot-hint">
                <b>Vergadertafel</b>
                Vraag de Raad
              </span>
            </button>

            <Link
              aria-label="Boekenkast: Second Brain"
              className="office-spot office-spot--books"
              href="/dashboard/second-brain"
            >
              <span className="office-spot-hint">
                <b>Boekenkast</b>
                Second Brain
              </span>
            </Link>
          </div>
        </div>

        {error && (
          <p className="error office-error" role="alert">
            {error}
          </p>
        )}

        <div className="office-desk-list">
          {desks.map((desk) => (
            <button
              className={`office-desk-card office-lamp--${desk.status.lamp.toLowerCase()}`}
              key={desk.id}
              onClick={() => openDesk(desk)}
              type="button"
            >
              <strong>
                <i aria-hidden="true">{LAMP_ICON[desk.status.lamp]}</i> {desk.name}
              </strong>
              <span>{desk.task}</span>
              <small>{desk.status.text}</small>
            </button>
          ))}
        </div>

        <nav aria-label="Snel naar" className="office-bar">
          <button onClick={() => setDrawer("chat")} type="button">
            Praat met de Director
          </button>
          <button onClick={() => setDrawer("missions")} type="button">
            Missiebord
          </button>
          <button onClick={() => setDrawer("create")} type="button">
            Nieuwe missie
          </button>
          <button onClick={() => setDrawer("council")} type="button">
            Vergadertafel
          </button>
          <Link href="/dashboard/second-brain">Second Brain</Link>
          <button
            aria-pressed={showHints}
            className="office-bar-hints"
            onClick={() => setShowHints((current) => !current)}
            type="button"
          >
            {showHints ? "Verberg klikplekken" : "Toon klikplekken"}
          </button>
        </nav>
      </div>

      {drawer && <div aria-hidden="true" className="office-backdrop" onClick={close} />}

      {/* Eén chat voor twee ingangen: het bureau van de Director en de
          vergadertafel. Zo blijft een getypt bericht staan. */}
      <OfficeDrawer
        onClose={close}
        open={drawer === "chat" || drawer === "council"}
        subtitle={
          drawer === "council"
            ? 'Typ je vraag en kies "Vraag de Raad": twee modellen kijken er onafhankelijk naar.'
            : "Overleg, plannen en besluiten."
        }
        title={drawer === "council" ? "Vergadertafel" : "Director"}
      >
        <DirectorChat />
      </OfficeDrawer>

      <OfficeDrawer
        onClose={close}
        open={drawer === "create"}
        subtitle="Leg vast wat er gebouwd moet worden."
        title="Builder"
      >
        <MissionCreatePanel />
        {error && <p className="error">{error}</p>}
        {mission && busy !== "create" && (
          <button className="secondary" onClick={() => setDrawer("missions")} type="button">
            Naar het missiebord
          </button>
        )}
      </OfficeDrawer>

      <OfficeDrawer
        onClose={close}
        open={drawer === "missions"}
        subtitle="De gekozen missie en alles wat ervoor liep."
        title="Missiebord"
      >
        <MissionExecutionPanel />
        <RecentMissionsPanel />
      </OfficeDrawer>

      <OfficeDrawer
        onClose={close}
        open={drawer === "progress"}
        subtitle="Wat is gehaald, en waarom iets is afgekeurd."
        title="QA"
      >
        <MissionProgressPanel />
      </OfficeDrawer>

      <OfficeDrawer
        onClose={close}
        open={drawer === "vacant"}
        subtitle={vacantDesk.task}
        title={vacantDesk.name}
      >
        <div className="office-vacant">
          <h3>Nog niet in dienst</h3>
          <p>
            Dit bureau staat klaar, maar {vacantDesk.name} is nog niet gebouwd en kan dus nog geen
            werk aannemen.
          </p>
          <button className="secondary" onClick={() => setDrawer("chat")} type="button">
            Bespreek het met de Director
          </button>
        </div>
      </OfficeDrawer>
    </div>
  );
}
