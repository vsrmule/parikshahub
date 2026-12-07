// Generates Drizzle SQL migrations for every service: one migration folder per
// service database (services never share tables). Usage: npm run db:generate [service]
import { execSync } from 'node:child_process';
const services = process.argv[2] ? [process.argv[2]] : ['registration', 'allocation', 'scanning', 'scoring', 'results', 'notification', 'audit'];
for (const s of services) {
  console.log(`== ${s}`);
  execSync(`npx drizzle-kit generate --dialect=postgresql --schema=./src/services/${s}/schema.ts --out=./migrations/${s}`, { stdio: 'inherit' });
}
