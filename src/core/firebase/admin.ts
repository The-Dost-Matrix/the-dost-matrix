import { readFileSync } from "node:fs";

import { getApps, initializeApp, cert, type App } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

/**
 * Server-only Firebase Admin SDK.
 *
 * Ondersteunt:
 * - FIREBASE_SERVICE_ACCOUNT_KEY
 * - FIREBASE_SERVICE_ACCOUNT_FILE
 */

function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY?.trim();
  const filePath = process.env.FIREBASE_SERVICE_ACCOUNT_FILE?.trim();

  if (raw) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(
        "FIREBASE_SERVICE_ACCOUNT_KEY kon niet als JSON worden gelezen.",
      );
    }
  }

  if (filePath) {
    try {
      const fileContents = readFileSync(filePath, "utf8");
      return JSON.parse(fileContents);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Onbekende fout";

      throw new Error(
        `FIREBASE_SERVICE_ACCOUNT_FILE kon niet worden gelezen: ${message}`,
      );
    }
  }

  throw new Error(
    "FIREBASE_SERVICE_ACCOUNT_KEY en FIREBASE_SERVICE_ACCOUNT_FILE ontbreken.",
  );
}

function getAdminApp(): App {
  const existing = getApps().find((app) => app.name === "matrix-admin");

  if (existing) {
    return existing;
  }

  return initializeApp(
    {
      credential: cert(loadServiceAccount()),
    },
    "matrix-admin",
  );
}

/**
 * Firestore, pas opgestart bij het eerste echte gebruik.
 *
 * Hier stond `getFirestore(getAdminApp())` direct bij het laden. `next build`
 * laadt elke API-route om de pagina's te verzamelen, en had daardoor een echte
 * servicesleutel nodig om te kunnen bouwen. Sinds de productiebuild in CI zit
 * (20 september 2026) faalde daarom élke pull request, en brandde de Builder
 * zijn drie herstelpogingen op aan een fout die niet in zijn werk zat. CI
 * krijgt bewust geen geheimen; dus mag laden er geen vragen.
 *
 * Ontbreekt de sleutel in de draaiende app, dan komt dezelfde foutmelding als
 * voorheen, maar bij het eerste verzoek in plaats van bij het laden.
 */
let firestore: Firestore | null = null;

export const adminDb: Firestore = new Proxy({} as Firestore, {
  get(_target, property) {
    firestore ??= getFirestore(getAdminApp());

    // Methoden vastmaken aan de echte instantie: de SDK gebruikt intern `this`.
    const value: unknown = Reflect.get(firestore, property, firestore);
    return typeof value === "function" ? value.bind(firestore) : value;
  },
});

export async function verifyIdToken(authorizationHeader: string | null) {
  const token = authorizationHeader?.replace(/^Bearer\s+/i, "").trim();

  if (!token) {
    throw new Error("Geen geldig sessietoken meegestuurd.");
  }

  return getAuth(getAdminApp()).verifyIdToken(token);
}
