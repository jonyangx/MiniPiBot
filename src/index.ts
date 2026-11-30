/** 服务入口薄壳：node src/index.ts / systemd ExecStart 直接运行 serveMain。 */
import { serveFatal, serveMain } from "./ops/serve.ts";

serveMain().catch(serveFatal);
