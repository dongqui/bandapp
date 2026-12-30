import { Module } from "@nestjs/common";
import { AnalysisModule } from "../../pipeline/analysis/analysis.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { DbModule } from "../../infra/db/db.module.js";
import { SessionsModule } from "../sessions/sessions.module.js";
import { StorageModule } from "../../infra/storage/storage.module.js";
import { TakesController } from "./takes.controller.js";
import { takesServiceProvider } from "./takes.service.js";

@Module({
  imports: [DbModule, AuthModule, SessionsModule, StorageModule, AnalysisModule],
  controllers: [TakesController],
  providers: [takesServiceProvider],
  exports: [takesServiceProvider],
})
export class TakesModule {}
