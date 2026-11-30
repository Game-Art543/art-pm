# MCP 伺服器（Supabase Edge Function `mcp`）

讓管理員、PM 用 Claude Code 或 Codex 查詢網站資料。目前唯讀。

- `core.js`：MCP 協定與所有查詢工具（跟執行環境無關）
- `engine.js`：`js/engine.js` 加上 `export default Engine;`（改排程引擎時要一起更新）
- `index.ts`：Edge Function 進入點

部署：Edge Function 以 `verify_jwt=false` 部署，`index.ts` 從這個 repo 的固定 commit 匯入 core.js、engine.js。
驗證用網站「設定 → API 金鑰」產生的金鑰（資料庫只存 SHA-256），查詢時以金鑰主人身分套用資料庫權限規則。
