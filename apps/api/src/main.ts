import 'reflect-metadata';
import fastifyCookie from '@fastify/cookie';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { loadAuthConfig } from './modules/auth/auth.config';

async function bootstrap() {
  const authConfig = loadAuthConfig();
  const adapter = new FastifyAdapter({
    bodyLimit: 1024 * 1024 * 3, // 3 MB to accommodate base64 2 MB logo payloads
    logger: true,
  });

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
    rawBody: true,
  });
  // Register HTTP-only cookie parser for rotating refresh tokens
  await app.register(fastifyCookie as never);
  app.setGlobalPrefix('api/v1');
  app.enableCors({ origin: authConfig.allowedOrigins, credentials: true });

  const port = Number(process.env.PORT || 3000);
  await app.listen(port, '0.0.0.0');
}

bootstrap().catch((err) => {
  console.error('DPMS API bootstrap failed:', err);
  process.exit(1);
});
