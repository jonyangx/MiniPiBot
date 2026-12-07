/** 服务入口薄壳：node src/index.ts / systemd ExecStart。 */
import { startServiceProcess } from "./ops/service-entry.ts";

void startServiceProcess();
