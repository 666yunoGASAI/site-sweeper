/** Serves the planted-problems fixture on a fixed port: `npm run fixture`, then sweep http://localhost:4321. */
import { startFixture } from './site.js';

const fixture = await startFixture(Number(process.env.PORT ?? 4321));
console.log(`Fixture site with planted problems: ${fixture.url}`);
