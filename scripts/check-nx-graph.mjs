import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// FW_GRAPH_FILE lets a caller supply a pre-generated graph: CI can reuse one it
// already produced, and the check's own negative test can run against a doctored
// copy without anyone having to add — and then remember to remove — a real
// layering violation.
const suppliedGraph = process.env.FW_GRAPH_FILE;
const graphPath = suppliedGraph ?? join(tmpdir(), "flowwright-nx-graph.json");

if (suppliedGraph === undefined) {
  execFileSync("pnpm", ["nx", "graph", `--file=${graphPath}`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
}

const graphFile = JSON.parse(readFileSync(graphPath, "utf8"));
const graph = graphFile.graph;

if (!graph?.nodes || !graph?.dependencies) {
  throw new Error(`Unexpected Nx graph shape in ${graphPath}`);
}

const expectedEdges = [
  ["@flowwright/web", "@flowwright/api-contract"],
  ["@flowwright/server-host", "@flowwright/control-plane"],
  ["@flowwright/server-host", "@flowwright/runtime"],
  ["@flowwright/server-host", "@flowwright/api-contract"],
  ["@flowwright/server-host", "@flowwright/store-postgres"],
  ["@flowwright/server-host", "@flowwright/store-s3"],
  // Provider adapters (App keys) are server-only — standalone workers mint
  // checkout tokens via the control plane's internal endpoint, not in-process.
  ["@flowwright/server-host", "@flowwright/provider-github"],
  ["@flowwright/provider-github", "@flowwright/control-plane"],
  ["@flowwright/server-host", "@flowwright/provider-gitlab"],
  ["@flowwright/provider-gitlab", "@flowwright/control-plane"],
  // devDependency: the GitLab adapter's tests drive it through the runtime.
  ["@flowwright/provider-gitlab", "@flowwright/runtime"],
  ["@flowwright/worker-host", "@flowwright/store-postgres"],
  ["@flowwright/worker-host", "@flowwright/store-s3"],
  ["@flowwright/worker-host", "@flowwright/executor-k8s"],
  ["@flowwright/executor-k8s", "@flowwright/runtime"],
  ["@flowwright/executor-k8s", "@flowwright/core"],
  ["@flowwright/control-plane", "@flowwright/runtime"],
  ["@flowwright/control-plane", "@flowwright/core"],
  ["@flowwright/control-plane", "@flowwright/api-contract"],
  ["@flowwright/runtime", "@flowwright/core"],
  // The runtime bundles the official plugins so the loader hook can resolve any
  // `@flowwright/plugin-*` a checked-out pipeline imports (they aren't published yet).
  ["@flowwright/runtime", "@flowwright/plugin-std"],
  ["@flowwright/runtime", "@flowwright/plugin-node"],
  ["@flowwright/runtime", "@flowwright/plugin-python"],
  ["@flowwright/runtime", "@flowwright/plugin-docker"],
  ["@flowwright/runtime", "@flowwright/plugin-git"],
  ["@flowwright/runtime", "@flowwright/plugin-cache"],
  ["@flowwright/runtime", "@flowwright/plugin-artifacts"],
  ["@flowwright/store-postgres", "@flowwright/runtime"],
  ["@flowwright/store-s3", "@flowwright/runtime"],
  ["@flowwright/worker-host", "@flowwright/runtime"],
  ["@flowwright/worker-host", "@flowwright/control-plane"],
  ["@flowwright/worker-host", "@flowwright/core"],
  ["@flowwright/cli", "@flowwright/core"],
  ["@flowwright/cli", "@flowwright/runtime"],
  ["@flowwright/plugin-node", "@flowwright/core"],
  ["@flowwright/plugin-docker", "@flowwright/core"],
  ["@flowwright/plugin-python", "@flowwright/core"],
  ["@flowwright/plugin-std", "@flowwright/core"],
  ["@flowwright/plugin-std", "@flowwright/plugin-git"],
  ["@flowwright/plugin-git", "@flowwright/core"],
  ["@flowwright/plugin-cache", "@flowwright/core"],
  ["@flowwright/plugin-artifacts", "@flowwright/core"],
  ["@flowwright/e2e", "@flowwright/cli"],
  ["@flowwright/e2e", "@flowwright/core"],
  // Outbound-network transport: policy-free, depends only on api-contract.
  ["@flowwright/outbound-network", "@flowwright/api-contract"],
  ["@flowwright/control-plane", "@flowwright/outbound-network"],
  ["@flowwright/server-host", "@flowwright/outbound-network"],
  ["@flowwright/worker-host", "@flowwright/outbound-network"],
];

const hasEdge = (source, target) =>
  (graph.dependencies[source] ?? []).some((dependency) => dependency.target === target);

const missingEdges = expectedEdges.filter(([source, target]) => !hasEdge(source, target));

// The list above is EXHAUSTIVE, not a minimum: any workspace edge missing from it
// is a layering violation. Checking only that expected edges are present would
// pass `core -> runtime` — which is the one thing this file exists to prevent.
const expected = new Set(expectedEdges.map(([source, target]) => `${source} -> ${target}`));
const unexpectedEdges = [];
for (const [source, dependencies] of Object.entries(graph.dependencies)) {
  for (const { target } of dependencies) {
    // Nx also emits `npm:zod`-style targets; layering is about workspace projects.
    if (!target.startsWith("@flowwright/")) continue;
    if (!expected.has(`${source} -> ${target}`)) unexpectedEdges.push([source, target]);
  }
}

if (missingEdges.length > 0) {
  console.error("Missing expected Nx graph edges:");
  for (const [source, target] of missingEdges) {
    console.error(`- ${source} -> ${target}`);
  }
}

if (unexpectedEdges.length > 0) {
  console.error("Unexpected Nx graph edges (layering violation, or a new dependency that belongs in expectedEdges):");
  for (const [source, target] of unexpectedEdges) {
    console.error(`- ${source} -> ${target}`);
  }
}

if (missingEdges.length > 0 || unexpectedEdges.length > 0) process.exit(1);

console.log(`Nx graph check passed (${expectedEdges.length} edges, exhaustive).`);
