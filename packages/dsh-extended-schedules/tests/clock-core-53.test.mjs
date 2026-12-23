/** The clock tests again, with the compiled schedule of core build 53. */
import { CORE_53, installWithSchedule } from './core-install.mjs';

process.env.CLOCK_INSTALL_ANCHOR = installWithSchedule(CORE_53);
await import('./clock.test.mjs?core=53');
await import('./clock-gateway.test.mjs?core=53');
