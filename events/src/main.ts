import { buildApp } from './app';
import { loadConfig } from './config';

async function start() {
  const config = loadConfig(process.env);
  const app = buildApp(config);
  try {
    await app.listen({ host: '0.0.0.0', port: config.port });
  } catch {
    app.log.error('The MONEI events app could not start');
    process.exitCode = 1;
  }
}

void start();
