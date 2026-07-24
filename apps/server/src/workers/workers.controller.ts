/**
 * Worker routes on the Nest host: read inventory plus drain/remove mutations,
 * each behind its permission and threading the audit actor.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { getWorkerDetail, listWorkers, removeWorker, setWorkerDraining, type Principal, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/workers")
export class WorkersController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  async list(): Promise<unknown> {
    return await listWorkers(this.ctx);
  }

  @Get(":id")
  async detail(@Param("id") id: string): Promise<unknown> {
    return unwrap(await getWorkerDetail(this.ctx, id));
  }

  @Post(":id/drain")
  @HttpCode(200)
  @RequirePermission("worker:drain")
  async drain(@Param("id") id: string, @Body() body: { draining?: unknown } | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const draining = typeof body?.draining === "boolean" ? body.draining : true;
    return unwrap(await setWorkerDraining(this.as(principal), id, draining));
  }

  @Delete(":id")
  @RequirePermission("worker:remove")
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await removeWorker(this.as(principal), id));
  }
}
