import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ApiRequestError, apiErrorMessage } from "../src/shared/lib/api";
import {
  canonicalUiLocale,
  SELECTABLE_UI_LOCALES,
  resolveLocale,
} from "../src/i18n/locale";
import { i18n, initI18n, loadCatalog } from "../src/i18n";

beforeAll(async () => {
  await initI18n();
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

describe("locale resolution", () => {
  it("canonicalizes supported regional browser locales", () => {
    expect(canonicalUiLocale("es-ES")).toBe("es");
    expect(canonicalUiLocale("pt-BR")).toBeNull();
  });

  it("uses released locales in profile, device, browser, server, then English precedence", () => {
    expect(
      resolveLocale({
        profile: "en",
        device: "es",
        browser: "es",
        server: "es",
      })
    ).toBe("en");
    expect(resolveLocale({ device: "es", browser: "en", server: "en" })).toBe(
      "es"
    );
    expect(resolveLocale({ server: "es" })).toBe("es");
    expect(resolveLocale({})).toBe("en");
  });

  it("includes stable and beta locales in normal selection", () => {
    expect(canonicalUiLocale("es-ES")).toBe("es");
    expect(SELECTABLE_UI_LOCALES).toEqual(["en", "es"]);
  });
});

describe("localized API errors", () => {
  it("translates known codes and preserves unknown compatibility messages", async () => {
    await i18n.changeLanguage("es");
    expect(
      apiErrorMessage(
        new ApiRequestError(401, {
          message: "invalid username or password",
          code: "auth.invalidCredentials",
        })
      )
    ).toBe("El nombre de usuario o la contraseña no son válidos.");
    expect(
      apiErrorMessage(
        new ApiRequestError(409, {
          message: "legacy message",
          code: "future.code",
        })
      )
    ).toBe("legacy message");
    await i18n.changeLanguage("en");
  });

  it("localizes structured parameters and generic HTTP fallbacks", () => {
    expect(
      apiErrorMessage(
        new ApiRequestError(409, {
          message: "workspace slug is taken",
          code: "workspaces.slugTaken",
          params: { slug: "platform" },
        })
      )
    ).toBe("The workspace slug “platform” is already taken.");
    expect(
      apiErrorMessage(new ApiRequestError(401, "legacy unauthorized"))
    ).toBe("Unauthorized. Sign in again.");
    expect(apiErrorMessage(new ApiRequestError(500, ""))).toBe(
      "Request failed (500)"
    );
    expect(apiErrorMessage(null)).toBe("Request failed.");
  });
});

describe("catalog loading", () => {
  it("keeps bundled English available when a namespace cannot be loaded", async () => {
    const failed = new Promise<string>((resolve) => {
      i18n.once("failedLoading", (_language, namespace) => resolve(namespace));
    });
    await i18n.loadNamespaces("missing-release-test");
    expect(await failed).toBe("missing-release-test");
    expect(i18n.t("actions.save", { ns: "common" })).toBe("Save");
  });

  it("uses the Castilian Spanish authentication terminology", async () => {
    const secondaryNamespaces = [
      "workers",
      "dashboard",
      "workspaces",
      "projects",
      "runs",
    ];
    await Promise.all(
      secondaryNamespaces.map(async (namespace) => {
        i18n.addResourceBundle(
          "es",
          namespace,
          await loadCatalog("es", namespace),
          true,
          true
        );
      })
    );
    await i18n.changeLanguage("es");
    expect(i18n.t("login.submit", { ns: "auth" })).toBe("Iniciar sesión");
    expect(i18n.t("profile.currentPassword", { ns: "auth" })).toBe(
      "Contraseña actual"
    );
    expect(i18n.t("actions.backToDashboard", { ns: "common" })).toBe(
      "Volver al panel"
    );
    expect(i18n.t("navigation.workers", { ns: "shell" })).toBe("Agentes");
    expect(i18n.t("columns.lastSeen", { ns: "workers" })).toBe("Señal de actividad");
    expect(i18n.t("heartbeat.healthy", { ns: "workers" })).toBe("Saludable");
    expect(i18n.t("capacity.noWorker", { ns: "dashboard", count: 2 })).toBe(
      "2 ejecuciones no tienen ningún agente compatible conectado"
    );
    expect(
      i18n.t("sections.archiveBody", {
        ns: "workspaces",
        name: "Equipo web",
      })
    ).toContain("¿Quieres archivar Equipo web?");
    expect(
      i18n.t("layout.deleteBody", {
        ns: "projects",
        name: "API pública",
      })
    ).toContain("¿Quieres eliminar el proyecto API pública?");
    expect(i18n.t("shown", { ns: "runs", count: 2 })).toBe(
      "Se muestran 2 ejecuciones"
    );
    expect(
      i18n.t("detail.cancelBody", { ns: "runs", runId: "run-42" })
    ).toContain("La ejecución run-42 se detendrá de inmediato.");
    expect(i18n.t("detail.available", { ns: "workers", count: 2 })).toBe(
      "2 puestos disponibles"
    );
    expect(
      i18n.t("deleteBody", { ns: "credentials", name: "npm-token" })
    ).toContain("¿Quieres eliminar «npm-token»?");
    expect(
      i18n.t("installation.summary", {
        ns: "integrations",
        provider: "GitHub",
        count: 2,
      })
    ).toBe("GitHub · 2 repositorios");
    expect(
      i18n.t("security.saveRateLimitBody", {
        ns: "settings",
        limit: 100,
        window: 60000,
      })
    ).toContain("100 solicitudes por cada 60000 ms");
    expect(
      i18n.t("users.deleteBody", { ns: "settings", name: "Lucía" })
    ).toContain("¿Quieres eliminar a Lucía?");
    expect(
      i18n.t("workerIdentities.rotateBody", {
        ns: "settings",
        name: "agente-producción",
      })
    ).toContain("tendrá que volver a registrarse con el nuevo");
    await i18n.changeLanguage("en");
  });
});
