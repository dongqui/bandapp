import { Module } from "@nestjs/common";
import { DbModule } from "../../infra/db/db.module.js";
import { StorageModule } from "../../infra/storage/storage.module.js";
import { usersServiceProvider, UsersService } from "./users.service.js";

@Module({
  imports: [DbModule, StorageModule],
  providers: [usersServiceProvider],
  exports: [UsersService],
})
export class UsersModule {}
