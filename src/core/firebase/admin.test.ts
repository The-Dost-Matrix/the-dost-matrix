import { generateKeyPairSync } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Bewaakt dat laden geen sleutel vraagt (anders faalt `next build` in CI) en
 * dat gebruiken dat nog steeds wél doet. Er gaat geen netwerkverkeer uit: een
 * documentverwijzing maken is puur lokaal.
 */
describe("firebase admin", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("FIREBASE_SERVICE_ACCOUNT_KEY", "");
    vi.stubEnv("FIREBASE_SERVICE_ACCOUNT_FILE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("laadt zonder sleutel, maar weigert het gebruik ervan", async () => {
    const { adminDb } = await import("./admin");

    expect(() => adminDb.collection("missions")).toThrow("ontbreken");
  });

  it("weigert een verzoek zonder sessietoken", async () => {
    const { verifyIdToken } = await import("./admin");

    await expect(verifyIdToken(null)).rejects.toThrow("Geen geldig sessietoken");
  });

  it("werkt met een sleutel als gewone Firestore, inclusief batch", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });

    vi.stubEnv(
      "FIREBASE_SERVICE_ACCOUNT_KEY",
      JSON.stringify({
        type: "service_account",
        project_id: "test-project",
        client_email: "test@test-project.iam.gserviceaccount.com",
        private_key: privateKey,
      }),
    );

    const { adminDb } = await import("./admin");
    const document = adminDb.collection("missions").doc("m-1");

    expect(document.path).toBe("missions/m-1");
    expect(() => adminDb.batch().set(document, { title: "x" })).not.toThrow();
  });
});
