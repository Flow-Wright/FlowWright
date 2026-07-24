import { describe, it, expect } from "vitest";
import { scanJenkinsfile, generatePipeline } from "../src/migrate.js";

const JENKINSFILE = `@Library('company-ci') _
pipeline {
  agent any
  stages {
    stage('Build') {
      agent { docker { image 'node:22' } }
      steps {
        sh 'pnpm install --frozen-lockfile'
        sh 'pnpm build'
      }
    }
    stage('Test') {
      steps {
        sh '''
          pnpm lint
          pnpm test
        '''
      }
    }
    stage('Deploy') {
      when { branch 'main' }
      steps {
        sh "pnpm deploy"
      }
    }
  }
  post { always { junit 'reports/*.xml' } }
}
`;

describe("scanJenkinsfile", () => {
  it("extracts stages, commands, containers and conditions", () => {
    const r = scanJenkinsfile(JENKINSFILE);
    expect(r.stages.map((s) => s.name)).toEqual(["Build", "Test", "Deploy"]);

    const build = r.stages[0]!;
    expect(build.commands).toEqual(["pnpm install --frozen-lockfile", "pnpm build"]);
    expect(build.container).toBe("node:22");

    const test = r.stages[1]!;
    expect(test.commands).toEqual(["pnpm lint", "pnpm test"]); // triple-quoted split into lines

    const deploy = r.stages[2]!;
    expect(deploy.when).toEqual({ kind: "branch", value: "main" });
  });

  it("flags features needing manual attention and scores difficulty", () => {
    const r = scanJenkinsfile(JENKINSFILE);
    expect(r.notes.some((n) => n.includes("shared library"))).toBe(true);
    expect(r.notes.some((n) => n.includes("post"))).toBe(true);
    expect(r.notes.some((n) => n.includes("plugin steps"))).toBe(true);
    expect(r.difficulty).toBe("hard"); // 3+ notes
  });
});

describe("generatePipeline", () => {
  it("emits valid-looking pipeline.ts with sh.raw and onBranch", () => {
    const code = generatePipeline(scanJenkinsfile(JENKINSFILE));
    expect(code).toContain('import { pipeline, stage, sh, onBranch } from "@flowwright/core"');
    expect(code).toContain('stage("Build", {');
    expect(code).toContain('container: "node:22"');
    expect(code).toContain('await sh.raw("pnpm install --frozen-lockfile");');
    expect(code).toContain('when: onBranch("main")');
    expect(code).toContain("// Needs manual attention:");
  });

  it("uses the simple stage form when there are no options", () => {
    const code = generatePipeline(scanJenkinsfile("pipeline { stages { stage('X') { steps { sh 'echo hi' } } } }"));
    expect(code).toContain('stage("X", async () => {');
    expect(code).toContain('await sh.raw("echo hi");');
  });
});

const PARALLEL_JENKINSFILE = `pipeline {
  environment {
    CI = 'true'
    TOKEN = credentials('api-token')
  }
  stages {
    stage('Install') { steps { sh 'pnpm install' } }
    stage('Checks') {
      parallel {
        stage('Lint') { steps { sh 'pnpm lint' } }
        stage('Test') {
          environment { NODE_ENV = 'test' }
          steps { sh 'pnpm test' }
        }
      }
    }
    stage('Build') { steps { sh 'pnpm build' } }
  }
  post {
    always { sh 'rm -rf tmp' }
    failure {
      sh 'echo failed'
      mail to: 'dev@acme.io'
    }
  }
}
`;

describe("scanJenkinsfile — post/parallel/environment mapping", () => {
  const r = scanJenkinsfile(PARALLEL_JENKINSFILE);

  it("drops the parallel wrapper and keeps branch stages with needs + concurrency", () => {
    expect(r.stages.map((s) => s.name)).toEqual(["Install", "Lint", "Test", "Build"]);
    expect(r.concurrency).toBe(2);
    const byName = (n: string) => r.stages.find((s) => s.name === n)!;
    expect(byName("Lint").needs).toEqual(["install"]);
    expect(byName("Test").needs).toEqual(["install"]);
    expect(byName("Build").needs).toEqual(["lint", "test"]);
    expect(byName("Install").needs).toBeUndefined();
    expect(byName("Lint").commands).toEqual(["pnpm lint"]); // not duplicated into a wrapper stage
  });

  it("extracts pipeline post sh commands per phase and notes unmapped steps", () => {
    expect(r.post).toEqual({ always: ["rm -rf tmp"], failure: ["echo failed"] });
    expect(r.notes.some((n) => n.includes("post { } steps beyond sh"))).toBe(true);
  });

  it("extracts literal environment entries; credentials() entries become a note", () => {
    expect(r.env).toEqual({ CI: "true" });
    expect(r.stages.find((s) => s.name === "Test")!.env).toEqual({ NODE_ENV: "test" });
    expect(r.notes.some((n) => n.includes("TOKEN"))).toBe(true);
  });

  it("does not flag mapped declarative parallel, but flags scripted map form", () => {
    expect(r.notes.some((n) => n.includes("parallel"))).toBe(false);
    const scripted = scanJenkinsfile("node { parallel lint: { sh 'a' }, test: { sh 'b' } }");
    expect(scripted.notes.some((n) => n.includes("scripted parallel"))).toBe(true);
  });
});

describe("generatePipeline — post/parallel/environment output", () => {
  const code = generatePipeline(scanJenkinsfile(PARALLEL_JENKINSFILE));

  it("emits concurrency, ids, needs, shared env and post handlers", () => {
    expect(code).toContain("concurrency: 2,");
    expect(code).toContain('id: "lint"');
    expect(code).toContain('needs: ["lint","test"]');
    expect(code).toContain("const env = {");
    expect(code).toContain('await sh.raw("pnpm install", { env });');
    expect(code).toContain("post: {");
    expect(code).toContain("always: async () => {");
    expect(code).toContain('await sh.raw("rm -rf tmp", { env });');
  });

  it("merges stage env over the shared env", () => {
    expect(code).toContain("{ ...env, ...{");
    expect(code).toContain('"NODE_ENV": "test"');
  });
});
