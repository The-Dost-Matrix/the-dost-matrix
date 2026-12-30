"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { OfficeRoom } from "@/components/office/office-room";
import { useAuth } from "@/domains/auth/auth-provider";
import { MissionEngineProvider } from "@/domains/missions/mission-engine-store";

/**
 * Het kantoor: de voordeur van The Dost Matrix in Old English-stijl.
 *
 * Alleen een andere ingang naar dezelfde panelen. Er staat hier geen eigen
 * missie- of chatlogica; de klassieke weergave met drie kolommen bestaat
 * ongewijzigd verder op /dashboard/command-center.
 */
export default function OfficePage() {
  const router = useRouter();
  const { user, loading } = useAuth();

  useEffect(() => {
    if (!loading && !user) {
      router.replace("/login");
    }
  }, [loading, user, router]);

  if (loading || !user) {
    return <main className="center-screen">Het kantoor gaat open...</main>;
  }

  return (
    <MissionEngineProvider>
      <OfficeRoom />
    </MissionEngineProvider>
  );
}
