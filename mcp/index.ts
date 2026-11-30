// Supabase Edge Function：美術專案管理 MCP 伺服器（唯讀）
// 部署時關閉 JWT 驗證（verify_jwt=false），改用網站產生的 API 金鑰驗證（見 core.js）。
// SUPABASE_DB_URL 是 Supabase 內建的環境變數，不需要另外設定。
import postgres from 'npm:postgres@3.4.5';
import Engine from './engine.js';
import { makeHandler } from './core.js';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 3, idle_timeout: 20, connection: { application_name: 'art-pm-mcp' } });
Deno.serve(makeHandler({ sql, Engine }));
