#!/usr/bin/env node
// Compatibility entry point. The canonical OpenCode integration now lives in
// integrations/opencode/bridge.mjs (Jalur B); this shim keeps the Jalur A
// command working:
//
//   node opencode-bridge/bridge.mjs
import { main } from '../integrations/opencode/bridge.mjs';

try {
  await main();
} catch {
  console.error('[opencode-bridge] gagal menjalankan bridge');
  process.exitCode = 1;
}
