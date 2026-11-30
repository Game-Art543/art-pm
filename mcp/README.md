# MCP 伺服器（Supabase Edge Function `mcp`）

讓管理員、PM 用 Claude Code 或 Codex 查詢與修改網站資料。唯讀金鑰只能查；可修改金鑰能增刪改專案、工項、行事曆、休假。

- `core.js`：MCP 協定與查詢工具（跟執行環境無關）
- `write.js`：修改工具（每個都支援 dry_run 預覽），修改紀錄標示〔AI〕
- `engine.js`：`js/engine.js` 加上 `export default Engine;`（改排程引擎時要一起更新）
- `index.ts`：Edge Function 進入點

部署：Edge Function 以 `verify_jwt=false` 部署，`index.ts` 從這個 repo 的固定 commit 匯入 core.js、write.js、engine.js；改了這些檔案後要用新的 commit 重新部署。
驗證用網站「設定 → API 金鑰」產生的金鑰（資料庫只存 SHA-256），查詢時以金鑰主人身分套用資料庫權限規則。
