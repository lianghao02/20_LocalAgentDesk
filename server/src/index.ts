import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication, type LocalAgentDeskApplication } from './app.js';

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = path.resolve(entry);
  return currentFile.toLowerCase() === invokedFile.toLowerCase();
}

export async function runServerCli(): Promise<LocalAgentDeskApplication> {
  const app = createApplication();
  const address = await app.start();

  // 僅於本機標準輸出顯示一次性連線資訊，絕不外傳或寫入任何遠端服務
  console.log('============================================================');
  console.log(` LocalAgentDesk 本機控制中樞已啟動（v${app.config.version}）`);
  console.log('============================================================');
  console.log(` 本機位址 (HTTP) : ${address.baseUrl}`);
  console.log(` 即時通道 (WS)   : ${address.wsUrl}`);
  console.log(` Session Token   : ${address.sessionToken}`);
  console.log(` 預設核准模式    : ${app.config.defaultApprovalMode}`);
  console.log(` 遙測狀態        : 已停用（Zero Telemetry）`);
  console.log('------------------------------------------------------------');
  console.log(' 按下 Ctrl+C 可安全關閉伺服器並清理所有子程序與資料庫連線。');

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`\n收到 ${signal} 訊號，正在優雅關閉 LocalAgentDesk…`);
    void app
      .stop()
      .then(() => {
        console.log('LocalAgentDesk 已安全關閉。');
        process.exit(0);
      })
      .catch((err) => {
        console.error('關閉 LocalAgentDesk 時發生錯誤：', err);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  return app;
}

if (isExecutedDirectly()) {
  void runServerCli().catch((err) => {
    console.error('啟動 LocalAgentDesk 失敗：', err);
    process.exit(1);
  });
}
