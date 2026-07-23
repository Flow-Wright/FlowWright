import { defineConfig } from "i18next-cli";

export default defineConfig({
  locales: ["en", "es"],
  extract: {
    input: ["src/**/*.{ts,tsx}"],
    output: "src/i18n/locales/{{language}}/{{namespace}}.json",
    defaultNS: "common",
    primaryLanguage: "en",
    secondaryLanguages: ["es"],
    removeUnusedKeys: false,
  },
});
