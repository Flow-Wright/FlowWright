/**
 * `flow export <target>` — generate a thin CI config that just runs `flow run`,
 * so a pipeline.ts can drop into an existing provider unchanged.
 */
import { makeColor } from "./format.js";
import type { Io } from "./io.js";

export type ExportTarget = "github-actions" | "gitlab-ci" | "jenkins";

export const EXPORT_TARGETS: readonly ExportTarget[] = ["github-actions", "gitlab-ci", "jenkins"];

const RUN = "npx @flowwright/cli run";

const GITHUB = `name: CI
on: [push, pull_request]
jobs:
  flow:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: ${RUN}
`;

const GITLAB = `flow:
  image: node:24
  script:
    - ${RUN}
`;

const JENKINS = `pipeline {
  agent { docker { image 'node:24' } }
  stages {
    stage('FlowWright') {
      steps {
        sh '${RUN}'
      }
    }
  }
}
`;

const PATHS: Record<ExportTarget, string> = {
  "github-actions": ".github/workflows/flowwright.yml",
  "gitlab-ci": ".gitlab-ci.yml",
  jenkins: "Jenkinsfile",
};

export function exportConfig(target: string): string | null {
  switch (target) {
    case "github-actions":
      return GITHUB;
    case "gitlab-ci":
      return GITLAB;
    case "jenkins":
      return JENKINS;
    default:
      return null;
  }
}

export function exportCommand(io: Io, target: string | undefined): number {
  const c = makeColor(io.color);
  if (target === undefined) {
    io.err(`usage: flow export <${EXPORT_TARGETS.join("|")}>\n`);
    return 1;
  }
  const config = exportConfig(target);
  if (config === null) {
    io.err(`${c.red("error:")} unknown export target: ${target} (try ${EXPORT_TARGETS.join(", ")})\n`);
    return 1;
  }
  io.out(`${c.dim(`# ${PATHS[target as ExportTarget]} — wraps your pipeline.ts; runs the same flow run`)}\n${config}`);
  return 0;
}
