import { describe, it, expect } from "vitest";
import { validateExecutionPlan, type ValidationResult, type ValidationCode } from "../src/validate.js";
import { webAppPlan } from "./fixtures/web-app.plan.js";

/** Pull the set of error codes out of a failed result for terse assertions. */
function codes(r: ValidationResult): ValidationCode[] {
  return r.ok ? [] : r.errors.map((e) => e.code);
}

/** A structurally-minimal valid plan, cloned per test and then broken. */
function basePlan(): Record<string, unknown> {
  return {
    version: 1,
    name: "p",
    stages: [
      {
        id: "a",
        name: "A",
        needs: [],
        when: { kind: "always" },
        timeout: null,
        continueOnError: false,
        retries: 0,
        steps: [{ id: "a:0", cmd: ["echo", "hi"], shell: false, raw: null, cwd: ".", env: {}, timeout: null }],
        produces: [],
        cacheKeys: [],
        dynamic: false,
      },
    ],
  };
}

describe("validateExecutionPlan — valid", () => {
  it("accepts the canonical doc-14 example", () => {
    const r = validateExecutionPlan(webAppPlan);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.plan.name).toBe("web-app");
  });

  it("accepts a minimal plan and narrows the type", () => {
    const r = validateExecutionPlan(basePlan());
    expect(r.ok).toBe(true);
  });

  it("accepts a stage with services", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].services = [
      { name: "db", image: "postgres:16", env: { POSTGRES_PASSWORD: "x" } },
      { name: "cache", image: "redis:7", args: ["--maxmemory", "64mb"] },
    ];
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("accepts a raw-shell step", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].steps = [
      { id: "a:0", cmd: null, shell: true, raw: "echo hi | cat", cwd: ".", env: {}, timeout: null },
    ];
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });
});

describe("validateExecutionPlan — structure", () => {
  it("rejects non-objects", () => {
    expect(codes(validateExecutionPlan(null))).toContain("not_object");
    expect(codes(validateExecutionPlan(42))).toContain("not_object");
  });

  it("flags unknown top-level fields", () => {
    const plan = { ...basePlan(), extra: 1 };
    expect(codes(validateExecutionPlan(plan))).toContain("unknown_field");
  });

  it("accepts an optional positive-integer concurrency and rejects bad values", () => {
    expect(validateExecutionPlan({ ...basePlan(), concurrency: 4 }).ok).toBe(true);
    expect(validateExecutionPlan(basePlan()).ok).toBe(true); // absent is fine (additive)
    expect(codes(validateExecutionPlan({ ...basePlan(), concurrency: 0 }))).toContain("bad_concurrency");
    expect(codes(validateExecutionPlan({ ...basePlan(), concurrency: -2 }))).toContain("bad_concurrency");
    expect(codes(validateExecutionPlan({ ...basePlan(), concurrency: 1.5 }))).toContain("bad_concurrency");
    expect(codes(validateExecutionPlan({ ...basePlan(), concurrency: "2" }))).toContain("bad_concurrency");
  });

  it("requires version/name/stages", () => {
    expect(codes(validateExecutionPlan({}))).toEqual(
      expect.arrayContaining(["missing_field", "missing_field", "missing_field"]),
    );
  });
});

describe("validateExecutionPlan — version policy", () => {
  it("rejects a newer version", () => {
    const r = validateExecutionPlan({ ...basePlan(), version: 3 });
    expect(codes(r)).toContain("unsupported_version");
  });

  it("rejects a non-positive / non-integer version", () => {
    expect(codes(validateExecutionPlan({ ...basePlan(), version: 0 }))).toContain("bad_version");
    expect(codes(validateExecutionPlan({ ...basePlan(), version: 1.5 }))).toContain("bad_version");
  });

  it("honours a higher maxVersion", () => {
    expect(validateExecutionPlan({ ...basePlan(), version: 2 }, { maxVersion: 2 }).ok).toBe(true);
  });
});

describe("validateExecutionPlan — stage ids", () => {
  it("rejects ids that break the pattern", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].id = "Bad_Id";
    expect(codes(validateExecutionPlan(plan))).toContain("bad_stage_id");
  });

  it("rejects duplicate stage ids", () => {
    const plan = basePlan();
    const s = (plan["stages"] as any[])[0];
    (plan["stages"] as any[]).push({ ...s });
    expect(codes(validateExecutionPlan(plan))).toContain("duplicate_stage_id");
  });
});

describe("validateExecutionPlan — needs graph", () => {
  it("rejects needs referencing an unknown stage", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].needs = ["ghost"];
    expect(codes(validateExecutionPlan(plan))).toContain("unknown_need");
  });

  it("rejects a self dependency", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].needs = ["a"];
    expect(codes(validateExecutionPlan(plan))).toContain("self_need");
  });

  it("detects a multi-stage cycle and reports the path", () => {
    const mk = (id: string, needs: string[]) => ({
      id,
      name: id.toUpperCase(),
      needs,
      when: { kind: "always" },
      timeout: null,
      continueOnError: false,
      retries: 0,
      steps: [],
      produces: [],
      cacheKeys: [],
      dynamic: false,
    });
    const plan = { version: 1, name: "p", stages: [mk("a", ["b"]), mk("b", ["c"]), mk("c", ["a"])] };
    const r = validateExecutionPlan(plan);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const cycle = r.errors.find((e) => e.code === "cycle");
      expect(cycle).toBeDefined();
      expect(cycle!.message).toMatch(/->/);
    }
  });

  it("accepts a valid DAG (diamond)", () => {
    const mk = (id: string, needs: string[]) => ({
      id,
      name: id,
      needs,
      when: { kind: "always" },
      timeout: null,
      continueOnError: false,
      retries: 0,
      steps: [],
      produces: [],
      cacheKeys: [],
      dynamic: false,
    });
    const plan = { version: 1, name: "p", stages: [mk("a", []), mk("b", ["a"]), mk("c", ["a"]), mk("d", ["b", "c"])] };
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });
});

describe("validateExecutionPlan — steps", () => {
  it("rejects shell:false with a non-null raw", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].steps[0].raw = "oops";
    expect(codes(validateExecutionPlan(plan))).toContain("step_inconsistent");
  });

  it("rejects shell:true without a raw string", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].steps[0] = {
      id: "a:0",
      cmd: ["echo"],
      shell: true,
      raw: null,
      cwd: ".",
      env: {},
      timeout: null,
    };
    expect(codes(validateExecutionPlan(plan))).toContain("step_inconsistent");
  });

  it("rejects duplicate step ids within a stage", () => {
    const plan = basePlan();
    const step = (plan["stages"] as any[])[0].steps[0];
    (plan["stages"] as any[])[0].steps.push({ ...step });
    expect(codes(validateExecutionPlan(plan))).toContain("duplicate_step_id");
  });

  it("rejects non-string env values", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].steps[0].env = { NODE_ENV: 1 };
    expect(codes(validateExecutionPlan(plan))).toContain("wrong_type");
  });
});

describe("validateExecutionPlan — when", () => {
  it("rejects an unknown when kind", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].when = { kind: "phase-of-moon" };
    expect(codes(validateExecutionPlan(plan))).toContain("bad_when");
  });

  it("rejects branch when missing equals", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].when = { kind: "branch" };
    expect(codes(validateExecutionPlan(plan))).toContain("bad_when");
  });

  it("accepts tag and dynamic variants", () => {
    const p1 = basePlan();
    (p1["stages"] as any[])[0].when = { kind: "tag", matches: "v*" };
    expect(validateExecutionPlan(p1).ok).toBe(true);

    const p2 = basePlan();
    (p2["stages"] as any[])[0].when = { kind: "dynamic", source: "(ctx) => true" };
    expect(validateExecutionPlan(p2).ok).toBe(true);
  });
});

describe("validateExecutionPlan — container", () => {
  it("accepts a string container and rejects a non-string one", () => {
    const ok = basePlan();
    (ok["stages"] as any[])[0].container = "node:22";
    expect(validateExecutionPlan(ok).ok).toBe(true);

    const bad = basePlan();
    (bad["stages"] as any[])[0].container = 123;
    expect(codes(validateExecutionPlan(bad))).toContain("wrong_type");
  });
});

describe("validateExecutionPlan — services", () => {
  const withServices = (services: unknown): Record<string, unknown> => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].services = services;
    return plan;
  };

  it("rejects a non-array and non-object members", () => {
    expect(codes(validateExecutionPlan(withServices("db")))).toContain("wrong_type");
    expect(codes(validateExecutionPlan(withServices(["db"])))).toContain("not_object");
  });

  it("rejects a bad name, missing image, and duplicate names", () => {
    expect(codes(validateExecutionPlan(withServices([{ name: "DB!", image: "postgres:16" }])))).toContain("bad_service");
    expect(codes(validateExecutionPlan(withServices([{ name: "db" }])))).toContain("missing_field");
    expect(
      codes(validateExecutionPlan(withServices([
        { name: "db", image: "postgres:16" },
        { name: "db", image: "mysql:8" },
      ]))),
    ).toContain("duplicate_service_name");
  });

  it("rejects bad env/args shapes and unknown keys", () => {
    expect(codes(validateExecutionPlan(withServices([{ name: "db", image: "i", env: { a: 1 } }])))).toContain("wrong_type");
    expect(codes(validateExecutionPlan(withServices([{ name: "db", image: "i", args: "run" }])))).toContain("wrong_type");
    expect(codes(validateExecutionPlan(withServices([{ name: "db", image: "i", ports: [5432] }])))).toContain("unknown_field");
  });
});

describe("validateExecutionPlan — cache keys", () => {
  it("rejects a bad cache op", () => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].cacheKeys = [{ op: "load", path: "x", key: "k", resolvedKey: null }];
    expect(codes(validateExecutionPlan(plan))).toContain("bad_cache_op");
  });
});

describe("validateExecutionPlan — credentials", () => {
  const withCreds = (creds: unknown): Record<string, unknown> => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].credentials = creds;
    return plan;
  };

  it("accepts a valid env-binding credential reference", () => {
    expect(validateExecutionPlan(withCreds([{ id: "npm-token", type: "secretText", binding: { kind: "env", name: "NPM_TOKEN" } }])).ok).toBe(true);
  });

  it("a plan without credentials still validates at version 1", () => {
    const r = validateExecutionPlan(basePlan());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.plan.version).toBe(1);
  });

  it("rejects duplicate env bindings within a stage", () => {
    const creds = [
      { id: "a", type: "secretText", binding: { kind: "env", name: "TOKEN" } },
      { id: "b", type: "secretText", binding: { kind: "env", name: "TOKEN" } },
    ];
    expect(codes(validateExecutionPlan(withCreds(creds)))).toContain("duplicate_credential_env");
  });

  it("rejects duplicate credential ids within a stage", () => {
    const creds = [
      { id: "a", type: "secretText", binding: { kind: "env", name: "X" } },
      { id: "a", type: "secretText", binding: { kind: "env", name: "Y" } },
    ];
    expect(codes(validateExecutionPlan(withCreds(creds)))).toContain("duplicate_credential_id");
  });

  it("rejects a bad env-var binding name", () => {
    expect(codes(validateExecutionPlan(withCreds([{ id: "a", type: "secretText", binding: { kind: "env", name: "1-bad" } }])))).toContain("bad_credentials");
  });

  it("rejects an unknown binding kind", () => {
    expect(codes(validateExecutionPlan(withCreds([{ id: "a", type: "secretText", binding: { kind: "socket", name: "P" } }])))).toContain("bad_credentials");
  });

  it("rejects a credential-bearing plan when the runtime does not support credentials", () => {
    const plan = withCreds([{ id: "a", type: "secretText", binding: { kind: "env", name: "TOKEN" } }]);
    expect(codes(validateExecutionPlan(plan, { supportsCredentials: false }))).toContain("unsupported_credentials");
    //...but a credential-free plan still passes on such a runtime.
    expect(validateExecutionPlan(basePlan(), { supportsCredentials: false }).ok).toBe(true);
  });
});

describe("validateExecutionPlan — typed credential bindings", () => {
  const withCreds = (creds: unknown): Record<string, unknown> => {
    const plan = basePlan();
    (plan["stages"] as any[])[0].credentials = creds;
    return plan;
  };

  it("accepts file, usernamePassword, and sshKey bindings", () => {
    const creds = [
      { id: "kc", type: "secretFile", binding: { kind: "file", pathVar: "KUBECONFIG" } },
      { id: "reg", type: "usernamePassword", binding: { kind: "usernamePassword", userEnv: "U", passEnv: "P" } },
      { id: "ssh", type: "sshPrivateKey", binding: { kind: "sshKey", pathVar: "KEY", passphraseEnv: "PASS" } },
    ];
    expect(validateExecutionPlan(withCreds(creds)).ok).toBe(true);
  });

  it("accepts an sshKey binding without a passphrase", () => {
    expect(validateExecutionPlan(withCreds([{ id: "ssh", type: "sshPrivateKey", binding: { kind: "sshKey", pathVar: "KEY" } }])).ok).toBe(true);
  });

  it("detects env collisions across different binding kinds in one stage", () => {
    const creds = [
      { id: "a", type: "secretText", binding: { kind: "env", name: "TOKEN" } },
      { id: "b", type: "secretFile", binding: { kind: "file", pathVar: "TOKEN" } },
    ];
    expect(codes(validateExecutionPlan(withCreds(creds)))).toContain("duplicate_credential_env");
  });

  it("detects a collision between the two usernamePassword env vars", () => {
    const creds = [{ id: "a", type: "usernamePassword", binding: { kind: "usernamePassword", userEnv: "SAME", passEnv: "SAME" } }];
    expect(codes(validateExecutionPlan(withCreds(creds)))).toContain("duplicate_credential_env");
  });

  it("rejects a bad path-var name in a file binding", () => {
    expect(codes(validateExecutionPlan(withCreds([{ id: "a", type: "secretFile", binding: { kind: "file", pathVar: "1bad" } }])))).toContain("bad_credentials");
  });

  it("rejects an unknown field in a binding", () => {
    expect(codes(validateExecutionPlan(withCreds([{ id: "a", type: "secretText", binding: { kind: "env", name: "OK", extra: 1 } }])))).toContain("unknown_field");
  });
});

describe("validateExecutionPlan — durations", () => {
  it("accepts every unit and null", () => {
    for (const timeout of [null, "500ms", "30s", "10m", "2h", "1.5h"]) {
      const p = basePlan();
      (p["stages"] as Record<string, unknown>[])[0]!["timeout"] = timeout;
      expect(codes(validateExecutionPlan(p))).toEqual([]);
    }
  });

  it("rejects a malformed stage timeout", () => {
    const p = basePlan();
    (p["stages"] as Record<string, unknown>[])[0]!["timeout"] = "10 minutes";
    expect(codes(validateExecutionPlan(p))).toEqual(["bad_duration"]);
  });

  it("rejects a unitless duration, which would silently mean milliseconds", () => {
    const p = basePlan();
    (p["stages"] as Record<string, unknown>[])[0]!["timeout"] = "10";
    const r = validateExecutionPlan(p);
    expect(codes(r)).toEqual(["bad_duration"]);
    if (!r.ok) expect(r.errors[0]!.message).toContain('did you mean "10s"');
  });

  it("rejects a malformed step timeout", () => {
    const p = basePlan();
    const stage = (p["stages"] as Record<string, unknown>[])[0]!;
    (stage["steps"] as Record<string, unknown>[])[0]!["timeout"] = "soon";
    expect(codes(validateExecutionPlan(p))).toEqual(["bad_duration"]);
  });
});
