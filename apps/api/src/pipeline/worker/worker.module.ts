import { Module } from "@nestjs/common";
import { geminiServiceProvider } from "../analysis/gemini.service.js";
import { billingChargeServiceProvider } from "../../modules/billing/billing-charge.service.js";
import { DbModule } from "../../infra/db/db.module.js";
import { NotificationsModule } from "../../modules/notifications/notifications.module.js";
import { QueueModule } from "../../infra/queue/queue.module.js";
import { StorageModule } from "../../infra/storage/storage.module.js";
import { analysisConsumerProvider } from "./analysis.consumer.js";
import { sessionAnalysisServiceProvider } from "./session-analysis.service.js";
import { sessionSweeperServiceProvider } from "./session-sweeper.service.js";
import { takeRecutServiceProvider } from "./take-recut.service.js";

@Module({
  imports: [QueueModule, DbModule, StorageModule, NotificationsModule],
  providers: [billingChargeServiceProvider, geminiServiceProvider, sessionAnalysisServiceProvider, takeRecutServiceProvider, sessionSweeperServiceProvider, analysisConsumerProvider],
})
export class WorkerModule {}
