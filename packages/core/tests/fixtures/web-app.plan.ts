/**
 * Canonical execution-plan fixture encoded as a typed {@link ExecutionPlan}.
 * This is a compile-time fixture: if the IR types drift, this file stops compiling.
 */
import { IR_VERSION, type ExecutionPlan } from "../../src/ir.js";

export const webAppPlan: ExecutionPlan = {
  version: IR_VERSION,
  name: "web-app",
  stages: [
    {
      id: "install",
      name: "Install",
      needs: [],
      when: { kind: "always" },
      timeout: null,
      continueOnError: false,
      retries: 0,
      steps: [
        {
          id: "install:0",
          cmd: ["pnpm", "install", "--frozen-lockfile"],
          shell: false,
          raw: null,
          cwd: ".",
          env: {},
          timeout: null,
        },
      ],
      produces: [],
      cacheKeys: [
        {
          op: "restore",
          path: "node_modules",
          key: "node-${hashFiles('pnpm-lock.yaml')}",
          resolvedKey: "node-3f9a1c",
        },
        {
          op: "save",
          path: "node_modules",
          key: "node-${hashFiles('pnpm-lock.yaml')}",
          resolvedKey: "node-3f9a1c",
        },
      ],
      dynamic: false,
    },
    {
      id: "test",
      name: "Test",
      needs: ["install"],
      when: { kind: "always" },
      timeout: "5m",
      continueOnError: false,
      retries: 0,
      steps: [
        {
          id: "test:0",
          cmd: ["pnpm", "test"],
          shell: false,
          raw: null,
          cwd: ".",
          env: { NODE_ENV: "test" },
          timeout: null,
        },
      ],
      produces: [],
      cacheKeys: [],
      dynamic: false,
    },
    {
      id: "build",
      name: "Build",
      needs: ["test"],
      when: { kind: "branch", equals: "main" },
      timeout: "10m",
      continueOnError: false,
      retries: 0,
      steps: [
        {
          id: "build:0",
          cmd: ["pnpm", "build"],
          shell: false,
          raw: null,
          cwd: ".",
          env: {},
          timeout: null,
        },
      ],
      produces: ["dist"],
      cacheKeys: [],
      dynamic: false,
    },
  ],
};
