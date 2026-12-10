import type { D1Migration } from "cloudflare:test";
import type { Env as OnetrayEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends OnetrayEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
