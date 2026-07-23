/**
 * Audit read on the Nest host. Audit records are sensitive operational data, so
 * this route is explicitly permission-gated with `audit:read`.
 */
import { Controller, Get, Inject, Query } from "@nestjs/common";
import { listAudit, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { RequirePermission } from "../auth/require-permission.js";

@Controller("api/audit")
export class AuditController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Get()
  @RequirePermission("audit:read")
  list(
    @Query("target") target: string | undefined,
    @Query("limit") limit: string | undefined,
    @Query("before") before: string | undefined,
  ): unknown {
    return listAudit(this.ctx, {
      ...(target !== undefined ? { target } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(before !== undefined ? { before: Number(before) } : {}),
    });
  }
}
