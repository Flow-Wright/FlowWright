import "i18next";
import common from "./locales/en/common.json";
import auth from "./locales/en/auth.json";
import settings from "./locales/en/settings.json";
import errors from "./locales/en/errors.json";
import shell from "./locales/en/shell.json";
import dashboard from "./locales/en/dashboard.json";
import workspaces from "./locales/en/workspaces.json";
import projects from "./locales/en/projects.json";
import runs from "./locales/en/runs.json";
import workers from "./locales/en/workers.json";
import credentials from "./locales/en/credentials.json";
import audit from "./locales/en/audit.json";
import integrations from "./locales/en/integrations.json";
import onboarding from "./locales/en/onboarding.json";
import notifications from "./locales/en/notifications.json";
declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "common";
    resources: {
      common: typeof common;
      auth: typeof auth;
      settings: typeof settings;
      errors: typeof errors;
      shell: typeof shell;
      dashboard: typeof dashboard;
      workspaces: typeof workspaces;
      projects: typeof projects;
      runs: typeof runs;
      workers: typeof workers;
      credentials: typeof credentials;
      audit: typeof audit;
      integrations: typeof integrations;
      onboarding: typeof onboarding;
      notifications: typeof notifications;
    };
  }
}
