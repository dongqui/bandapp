import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { DbModule } from "../../infra/db/db.module.js";
import { NotificationsModule } from "../notifications/notifications.module.js";
import { SessionsModule } from "../sessions/sessions.module.js";
import { TakesModule } from "../takes/takes.module.js";
import { CommentsController } from "./comments.controller.js";
import { commentsServiceProvider } from "./comments.service.js";

@Module({
  imports: [DbModule, AuthModule, TakesModule, SessionsModule, NotificationsModule],
  controllers: [CommentsController],
  providers: [commentsServiceProvider],
})
export class CommentsModule {}
