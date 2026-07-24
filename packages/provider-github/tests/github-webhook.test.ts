/**
 * GitHub webhook verify + normalize. Offline: signatures are computed with
 * the same HMAC the adapter verifies, and payloads are hand-built minimal GitHub shapes.
 */
import { describe, it, expect } from "vitest";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { GitHubAppProvider } from "../src/github-provider.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const WEBHOOK_SECRET = "whsec_test_0123456789";

function provider(): GitHubAppProvider {
  return new GitHubAppProvider({ appId: "12345", appSlug: "flowwright-ci", privateKey, webhookSecret: WEBHOOK_SECRET });
}

function sign(body: string): string {
  return `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`;
}

function request(event: string, delivery: string, payload: unknown, signature?: string) {
  const rawBody = JSON.stringify(payload);
  return {
    headers: {
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": signature ?? sign(rawBody),
      "content-type": "application/json",
    },
    rawBody,
  };
}

describe("GitHubAppProvider webhooks", () => {
  it("verifies a correctly-signed webhook and rejects a bad signature", async () => {
    const p = provider();
    const good = request("push", "d1", { ref: "refs/heads/main", after: "abc", repository: { id: 1 }, installation: { id: 42 }, sender: { id: 5, login: "dev" } });
    const verified = await p.verifyWebhook(good, undefined);
    expect(verified).not.toBeNull();
    expect(verified?.eventType).toBe("push");
    expect(verified?.deliveryId).toBe("d1");

    const bad = request("push", "d2", { ref: "refs/heads/main" }, "sha256=deadbeef");
    expect(await p.verifyWebhook(bad, undefined)).toBeNull();
  });

  it("normalizes a push event", async () => {
    const p = provider();
    const verified = await p.verifyWebhook(request("push", "d3", { ref: "refs/heads/main", after: "sha-main", repository: { id: 7 }, installation: { id: 42 }, sender: { id: 5, login: "dev" } }), undefined);
    const event = await p.normalizeEvent(verified!);
    expect(event).toMatchObject({ provider: "github", type: "push", ref: "refs/heads/main", sha: "sha-main", headRef: "main", repositoryId: "7", installationId: "42", fork: false, deliveryId: "d3" });
    expect(event?.sender).toEqual({ id: "5", login: "dev" });
  });

  it("normalizes a tag push as a tag event", async () => {
    const p = provider();
    const verified = await p.verifyWebhook(request("push", "d4", { ref: "refs/tags/v1.2.0", after: "sha-tag", repository: { id: 7 }, installation: { id: 42 }, sender: { id: 5, login: "dev" } }), undefined);
    const event = await p.normalizeEvent(verified!);
    expect(event).toMatchObject({ type: "tag", ref: "refs/tags/v1.2.0", sha: "sha-tag", headRef: "v1.2.0" });
  });

  it("normalizes a pull_request and flags a fork", async () => {
    const p = provider();
    const prPayload = (fork: boolean, headFull: string) => ({
      action: "opened",
      number: 17,
      pull_request: { head: { ref: "feature", sha: "sha-head", repo: { fork, full_name: headFull } }, base: { ref: "main", sha: "sha-base", repo: { full_name: "acme/api" } } },
      repository: { id: 7 },
      installation: { id: 42 },
      sender: { id: 5, login: "dev" },
    });
    const same = await p.normalizeEvent((await p.verifyWebhook(request("pull_request", "d5", prPayload(false, "acme/api")), undefined))!);
    expect(same).toMatchObject({ type: "pull_request", action: "opened", changeNumber: 17, sha: "sha-head", headRef: "feature", baseRef: "main", fork: false, ref: "refs/pull/17/head" });

    const forked = await p.normalizeEvent((await p.verifyWebhook(request("pull_request", "d6", prPayload(true, "attacker/api")), undefined))!);
    expect(forked?.fork).toBe(true);
    // A cross-repo PR (head full_name != base full_name) is also a fork.
    const crossRepo = await p.normalizeEvent((await p.verifyWebhook(request("pull_request", "d7", prPayload(false, "someone/api")), undefined))!);
    expect(crossRepo?.fork).toBe(true);
  });

  it("ignores unsupported events", async () => {
    const p = provider();
    const verified = await p.verifyWebhook(request("issues", "d8", { action: "opened", repository: { id: 7 }, installation: { id: 42 }, sender: { id: 5, login: "x" } }), undefined);
    expect(await p.normalizeEvent(verified!)).toBeNull();
  });
});
