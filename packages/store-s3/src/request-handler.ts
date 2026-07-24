/**
 * Build an AWS SDK request handler bound to proxy-aware node agents.
 * The agents come from `@flowwright/outbound-network`; when none are supplied
 * (direct route or no proxy) the S3 client keeps its default handler.
 */
import type { Agent as HttpAgent } from "node:http";
import type { Agent as HttpsAgent } from "node:https";
import { NodeHttpHandler } from "@smithy/node-http-handler";

export interface ProxyNodeAgents {
  httpAgent?: HttpAgent;
  httpsAgent?: HttpsAgent;
}

export function proxyRequestHandler(agents: ProxyNodeAgents | undefined): NodeHttpHandler | undefined {
  if (agents === undefined || (agents.httpAgent === undefined && agents.httpsAgent === undefined)) return undefined;
  return new NodeHttpHandler({
    ...(agents.httpAgent !== undefined ? { httpAgent: agents.httpAgent } : {}),
    ...(agents.httpsAgent !== undefined ? { httpsAgent: agents.httpsAgent } : {}),
  });
}
