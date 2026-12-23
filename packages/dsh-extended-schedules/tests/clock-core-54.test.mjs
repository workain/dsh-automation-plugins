/** The clock tests again, with the compiled schedule of core build 54. */
import { CORE_54, installWithSchedule } from './core-install.mjs';

process.env.CLOCK_INSTALL_ANCHOR = installWithSchedule(CORE_54);
await import('./clock.test.mjs?core=54');
await import('./clock-gateway.test.mjs?core=54');
