import { NestFactory } from "@nestjs/core";
import { WorkerModule } from "./pipeline/worker/worker.module.js";
import { AnalysisConsumer } from "./pipeline/worker/analysis.consumer.js";
import { SessionSweeperService } from "./pipeline/worker/session-sweeper.service.js";

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const consumer = app.get(AnalysisConsumer);
  const sweeper = app.get(SessionSweeperService);

  const shutdown = async () => {
    sweeper.stop();
    consumer.stop();
    await app.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // 컨슈머 루프와 따로 돈다 — 긴 분석 한 건이 큐를 붙잡고 있어도 멈춘 세션 정리는 계속된다.
  sweeper.start();
  await consumer.start();
}
await bootstrap();
