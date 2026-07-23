/**
 * Policy-as-code over the execution-plan IR. A policy is declarative rules a plan
 * must satisfy; `evaluatePolicy` checks a (validated) IR against them. Because it
 * operates on the serializable IR — not closures — a server can gate uploaded
 * plans before running them.
 */
import type { ExecutionPlan } from "./ir.js";

export interface Policy {
  /** Stage ids or names (case-insensitive) that must be present. */
  requireStages?: string[];
  /** Stage ids or names that must NOT be present. */
  forbidStages?: string[];
  /** Substrings that may not appear in any step command. */
  forbidCommands?: string[];
  /** If true, no step may use the raw shell form. */
  forbidShell?: boolean;
  /** If set, every stage container must be in this allow-list. */
  allowedContainers?: string[];
  /** If true, every stage container must be digest-pinned (`image@sha256:…`) — a
   * mutable tag (`node:22`) is rejected, for reproducible builds. */
  requireDigestPinnedImages?: boolean;

  // --- Routing policy: checked by validateProjectRouting (config-time)
  // and evaluateRoutingPolicy (run-time), not by evaluatePolicy. ---
  /** If set, a project/run may only require worker labels in this allow-list. */
  allowedLabels?: string[];
  /** If set, a project/run may only require worker capabilities in this allow-list. */
  allowedCapabilities?: string[];
  /** Worker labels every project/run must require (e.g. force `linux`). */
  requireLabels?: string[];
  /** If true, a plan with container stages must require a container-runtime
   * capability (`docker` or `kubernetes`). */
  requireDockerForContainers?: boolean;
  /** Worker labels considered "production": runs requiring one are branch/tag-gated. */
  productionLabels?: string[];
  /** When a production label is required, the branch must be in this list (if set). */
  productionBranches?: string[];
  /** ...or the tag must match one of these globs (if set). */
  productionTags?: string[];
}

export interface PolicyViolation {
  /** The policy knob violated, or `workerTrust` for the worker-trust gate
   * (enforcement derived from `productionLabels`, not a knob of its own). */
  rule: keyof Policy | "workerTrust";
  message: string;
  stageId?: string;
}

export interface PolicyResult {
  ok: boolean;
  violations: PolicyViolation[];
}

/** Identity helper for authoring a typed policy. */
export function policy(p: Policy): Policy {
  return p;
}

export function evaluatePolicy(plan: ExecutionPlan, p: Policy): PolicyResult {
  const violations: PolicyViolation[] = [];

  const keys = new Set<string>();
  for (const s of plan.stages) {
    keys.add(s.id.toLowerCase());
    keys.add(s.name.toLowerCase());
  }

  for (const req of p.requireStages ?? []) {
    if (!keys.has(req.toLowerCase())) violations.push({ rule: "requireStages", message: `required stage "${req}" is missing` });
  }
  for (const forb of p.forbidStages ?? []) {
    if (keys.has(forb.toLowerCase())) violations.push({ rule: "forbidStages", message: `forbidden stage "${forb}" is present` });
  }

  for (const stage of plan.stages) {
    for (const step of stage.steps) {
      // Write steps have no argv; surface `write <path>` so path-based forbid rules still apply.
      const command = step.shell ? step.raw : step.cmd !== null ? step.cmd.join(" ") : `write ${step.write.path}`;
      for (const bad of p.forbidCommands ?? []) {
        if (command.includes(bad)) {
          violations.push({ rule: "forbidCommands", message: `command contains forbidden text "${bad}"`, stageId: stage.id });
        }
      }
      if (p.forbidShell === true && step.shell) {
        violations.push({ rule: "forbidShell", message: "raw shell step is not allowed", stageId: stage.id });
      }
    }
    // Container rules cover the stage image and every service (sidecar) image.
    const images = [...(stage.container !== undefined ? [stage.container] : []), ...(stage.services ?? []).map((s) => s.image)];
    for (const image of images) {
      if (p.allowedContainers !== undefined && !p.allowedContainers.includes(image)) {
        violations.push({ rule: "allowedContainers", message: `container "${image}" is not in the allow-list`, stageId: stage.id });
      }
      if (p.requireDigestPinnedImages === true && !/@sha256:[0-9a-f]{64}$/.test(image)) {
        violations.push({ rule: "requireDigestPinnedImages", message: `container "${image}" must be digest-pinned (image@sha256:…) for reproducibility`, stageId: stage.id });
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

/** The routing a project/run declares (policy input — never any secret). */
export interface RoutingRequirements {
  requiredLabels: string[];
  requiredCapabilities: string[];
}

/**
 * Config-time routing check: a project's required labels/capabilities must
 * be within the allow-lists and include every `requireLabels` entry. Used when
 * creating/updating a project so disallowed routing can't be configured.
 */
export function validateProjectRouting(routing: RoutingRequirements, p: Policy): PolicyResult {
  const violations: PolicyViolation[] = [];
  if (p.allowedLabels !== undefined) {
    for (const l of routing.requiredLabels) {
      if (!p.allowedLabels.includes(l)) violations.push({ rule: "allowedLabels", message: `required label "${l}" is not in the allowed set` });
    }
  }
  if (p.allowedCapabilities !== undefined) {
    for (const c of routing.requiredCapabilities) {
      if (!p.allowedCapabilities.includes(c)) violations.push({ rule: "allowedCapabilities", message: `required capability "${c}" is not in the allowed set` });
    }
  }
  for (const l of p.requireLabels ?? []) {
    if (!routing.requiredLabels.includes(l)) violations.push({ rule: "requireLabels", message: `policy requires every project to route on label "${l}"` });
  }
  return { ok: violations.length === 0, violations };
}

/** Run-time routing context: routing + plan/git facts policy needs. */
export interface RoutingContext extends RoutingRequirements {
  /** True if the plan has any container stage (for the docker-capability rule). */
  hasContainerStages: boolean;
  branch?: string;
  tag?: string;
  /** Whether the claiming worker authenticated against a
   * server-owned identity. Production routing requires a trusted worker. */
  workerTrusted?: boolean;
  /** Labels the worker's identity is server-trusted for. Production
   * labels must be covered by these — a self-asserted label never satisfies them. */
  workerTrustedLabels?: string[];
}

/**
 * Run-time routing check: everything {@link validateProjectRouting} checks,
 * plus container-stages-need-docker-capability and branch/tag gating for runs that
 * require a production label.
 */
export function evaluateRoutingPolicy(ctx: RoutingContext, p: Policy): PolicyResult {
  const violations: PolicyViolation[] = [...validateProjectRouting(ctx, p).violations];

  if (
    p.requireDockerForContainers === true &&
    ctx.hasContainerStages &&
    !ctx.requiredCapabilities.includes("docker") &&
    !ctx.requiredCapabilities.includes("kubernetes")
  ) {
    violations.push({
      rule: "requireDockerForContainers",
      message: "container stages require the `docker` or `kubernetes` capability to route to a container-capable worker",
    });
  }

  const prodLabels = (p.productionLabels ?? []).filter((l) => ctx.requiredLabels.includes(l));
  const requiresProd = prodLabels.length > 0;
  if (requiresProd && (p.productionBranches !== undefined || p.productionTags !== undefined)) {
    const branchOk = p.productionBranches !== undefined && ctx.branch !== undefined && p.productionBranches.includes(ctx.branch);
    const tagOk = p.productionTags !== undefined && ctx.tag !== undefined && p.productionTags.some((g) => globMatch(g, ctx.tag!));
    if (!branchOk && !tagOk) {
      violations.push({ rule: "productionBranches", message: "production routing is restricted to the allowed branches/tags" });
    }
  }

  // Production runs may execute only on a server-trusted worker that
  // authenticated against a server-owned identity whose trusted labels cover the
  // production labels. A self-asserted production label never satisfies this —
  // the executor's labels are untrusted hints. Fail closed when trust is unknown.
  if (requiresProd) {
    const trustedLabels = new Set(ctx.workerTrustedLabels ?? []);
    if (ctx.workerTrusted !== true) {
      violations.push({ rule: "workerTrust", message: "production routing requires an authenticated, trusted worker" });
    } else {
      const missing = prodLabels.filter((l) => !trustedLabels.has(l));
      if (missing.length > 0) {
        violations.push({ rule: "workerTrust", message: `worker is not server-trusted for production label(s): ${missing.join(", ")}` });
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

/** Minimal glob (`*` wildcards) for tag matching, mirroring the runtime's `when` matcher. */
function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(value);
}
