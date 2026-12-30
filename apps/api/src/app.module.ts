import { Module } from "@nestjs/common";
import { HealthModule } from "./common/health/health.module.js";
import { AuthModule } from "./modules/auth/auth.module.js";
import { UsersModule } from "./modules/users/users.module.js";
import { BandsModule } from "./modules/bands/bands.module.js";
import { MembershipsModule } from "./modules/memberships/memberships.module.js";
import { InvitesModule } from "./modules/invites/invites.module.js";
import { SessionsModule } from "./modules/sessions/sessions.module.js";
import { RecordingsModule } from "./modules/recordings/recordings.module.js";
import { TakesModule } from "./modules/takes/takes.module.js";
import { CommentsModule } from "./modules/comments/comments.module.js";
import { StorageModule } from "./infra/storage/storage.module.js";
import { AnalysisModule } from "./pipeline/analysis/analysis.module.js";
import { NotificationsHttpModule } from "./modules/notifications/notifications-http.module.js";
import { BillingModule } from "./modules/billing/billing.module.js";
import { SupportModule } from "./modules/support/support.module.js";
import { DbModule } from "./infra/db/db.module.js";

@Module({
  imports: [
    HealthModule,
    AuthModule,
    UsersModule,
    BandsModule,
    MembershipsModule,
    InvitesModule,
    SessionsModule,
    RecordingsModule,
    TakesModule,
    CommentsModule,
    StorageModule,
    AnalysisModule,
    NotificationsHttpModule,
    BillingModule,
    SupportModule,
    DbModule,
  ],
})
export class AppModule {}
