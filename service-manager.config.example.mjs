// Example service-manager config.
// Copy this to `service-manager.config.mjs` at your project root and edit.
//
// Each service entry: { name, command, port, ...optional }
//   name              short id used in CLI args and the monitor UI
//   command           shell command (string) or argv array (string[])
//   port              the TCP port the service listens on once ready
//   healthUrl         optional HTTP path to check (e.g. "/api/health");
//                     a 200 response with body {"status":"ok"} marks the
//                     service ready. Set healthExpect: null to accept any 200.
//   healthExpect      override the "ok" check (default 'ok'; null = any 200)
//   cwd               working directory (default: process cwd)
//   env               extra env vars merged with process.env
//   startTimeoutSec   how long to wait for the port to open (default 180)
//   healthTimeoutSec  how long to wait for healthUrl (default 30)
//
// External services (postgres, redis, etc.) are shown in status but never
// started/stopped by the manager.
//
// Tasks: long-running commands that need exclusive access to one or more
// services (db migrations, fixture loads, schema snapshots). The manager
// stops the listed services, holds a lock file, runs the command with full
// stdio, then restarts the services if the task succeeded.

export default {
  stateDir: '.dev-services',

  services: [
    {
      name: 'api',
      command: 'pnpm --filter @myapp/api dev',
      port: 3000,
      healthUrl: '/health',
    },
    {
      name: 'web',
      command: 'pnpm --filter @myapp/web dev',
      port: 3001,
    },
    {
      name: 'worker',
      command: ['node', 'apps/worker/dist/index.js'],
      port: 3002,
      env: { LOG_LEVEL: 'debug' },
    },
  ],

  external: [
    { name: 'postgres', port: 5432 },
    { name: 'redis',    port: 6379 },
  ],

  tasks: {
    migrate: {
      description: 'Apply pending DB migrations',
      stopServices: ['api', 'worker'],
      command: 'pnpm --filter @myapp/api exec prisma migrate dev',
    },
    seed: {
      description: 'Seed dev fixtures',
      stopServices: ['api'],
      command: 'pnpm --filter @myapp/api exec tsx scripts/seed.ts',
    },
  },
};
