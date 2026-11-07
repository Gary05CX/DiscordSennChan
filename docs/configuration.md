# 安裝與設定

## 第一次啟動

1. 安裝 [Bun 1.3.3 或以上](https://bun.sh/docs/installation)。為這隻 Bot 在 Discord Developer Portal 建立 application，開啟 **Message Content Intent**，用 `bot`、`applications.commands` scopes 邀請到測試伺服器，授予檢視頻道、讀取訊息歷史及傳送訊息的權限。
2. 執行 `cp .env.example .env`。填寫 `DISCORD_TOKEN`、`DISCORD_TEST_GUILD_ID`、`LLM_PROVIDER`、`LLM_MODEL`，以及所選 API 的金鑰。使用自架相容 API 時，可以直接填 `LLM_BASE_URL`。本機服務無金鑰時可留空。
3. 執行下列指令。在測試頻道提及 Bot，即可確認它能回覆；需要自動聊天時再執行 `/install`。

```sh
bun install --frozen-lockfile --ignore-scripts
bun run config:check
bun run commands:deploy --scope guild
bun run start
```

`config:check` 驗證環境變數和 JSON、列出資料庫類型和模型名稱，不連線，也不顯示金鑰。正式部署可改用 `bun run commands:deploy --scope global`。Ubuntu 的服務與備份見 [部署手冊](ubuntu.md)。

## 選擇資料庫

| 選項 | 設定 | 使用方式 |
| --- | --- | --- |
| DuckDB（新安裝預設） | 不需設定，或設 `DATABASE_DRIVER=duckdb`；`DUCKDB_PATH` 可自訂 | 首次啟動自動建立並遷移資料庫。預設 `.state/bot.duckdb`，或放在自訂 `SPOOL_DIR` 的上一層 |
| PostgreSQL + pgvector | 設 `DATABASE_DRIVER=postgres` 和 `DATABASE_URL` | 在目標 DB 執行 `CREATE EXTENSION IF NOT EXISTS vector;`，再執行 `bun run db:migrate` |

原有安裝若已填 `DATABASE_URL` 且未指定 driver，仍用 PostgreSQL。更新時先備份，停止 Bot，再執行 `bun run db:migrate`。切換 driver 會使用另一個資料庫，現有紀錄不會自動搬移。

DuckDB 可保存對話、指令、稽核、用量及向量記憶，不需另裝資料庫或向量 extension。每個檔案只供一個 Bot 程序使用。多隻 Bot 要用不同的資料庫和佇列目錄；需讓多個程序存取同一資料庫時用 PostgreSQL。DuckDB 檔案應放在本機磁碟和只允許 Bot 帳號存取的目錄，停機後備份或使用 CLI 查閱。

## 供應商預設

下表的名稱可填入 `LLM_PROVIDER`，不用另找 API root。選擇該供應商支援 OpenAI 相容 `/chat/completions` 及 JSON 物件輸出的模型，將 ID 填入 `LLM_MODEL`。用單一供應商時，也可把金鑰直接放在 `LLM_API_KEY`。

| 名稱 | API root | 預設環境變數 |
| --- | --- | --- |
| [`openai`](https://developers.openai.com/api/reference/resources/chat) | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| [`openrouter`](https://openrouter.ai/developers) | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| [`deepseek`](https://api-docs.deepseek.com/) | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| [`gemini`](https://ai.google.dev/gemini-api/docs/openai) | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` |
| [`groq`](https://console.groq.com/docs/openai) | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` |
| [`mistral`](https://docs.mistral.ai/api) | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` |
| [`together`](https://docs.together.ai/docs/inference/openai-compatibility) | `https://api.together.ai/v1` | `TOGETHER_API_KEY` |
| [`fireworks`](https://docs.fireworks.ai/tools-sdks/openai-compatibility) | `https://api.fireworks.ai/inference/v1` | `FIREWORKS_API_KEY` |
| [`xai`](https://docs.x.ai/developers/rest-api-reference) | `https://api.x.ai/v1` | `XAI_API_KEY` |
| [`wafer`](https://docs.wafer.ai/serverless/models) | `https://pass.wafer.ai/v1` | `WAFER_API_KEY` |
| [`ollama`](https://docs.ollama.com/api/openai-compatibility) | `http://127.0.0.1:11434/v1` | 無 |
| [`lmstudio`](https://lmstudio.ai/docs/developer/openai-compat) | `http://127.0.0.1:1234/v1` | 無 |
| [`vllm`](https://docs.vllm.ai/en/stable/serving/openai_compatible_server/) | `http://127.0.0.1:8000/v1` | 無 |

本機模型須先下載並啟動 API。部分模型的 JSON 或參數支援不同；如端點不接受 `response_format`，在 JSON 對該路線設 `"jsonMode": false`，Bot 仍會要求並驗證 JSON。OpenAI 和 Groq 預設送 `max_completion_tokens`，其他送 `max_tokens`；可用 `tokenParameter` 覆寫。預設省略供應商的 `reasoning_effort`，可在模型設定指定。

向量記憶獨立設定：填 `EMBEDDING_PROVIDER` 或 `EMBEDDING_BASE_URL`，再填 `EMBEDDING_MODEL`。須確認端點支援相容的 `/embeddings`；可用 `EMBEDDING_API_KEY` 或上表的金鑰變數。聊天供應商切換不會更換 embedding，避免把不同模型的向量混在同一次檢索。

## 設定備用供應商與參數

Bot 預設讀專案內的 `config.json`。可從 [config.example.json](../config.example.json) 複製，也可用 `BOT_CONFIG_PATH` 指向自訂檔案，例如 `config.local.json`。金鑰只放在環境變數或 `.env`；`apiKeyEnv` 只接受變數名稱。修改後執行 `bun run config:check`，再重啟 Bot。

```json
{
  "llmProviders": [
    { "id": "primary", "provider": "deepseek", "model": "deepseek-flash" },
    { "id": "backup", "provider": "openai", "model": "gpt-4o-mini" }
  ],
  "modelDefaults": { "maxOutputTokens": 4096, "maxAttempts": 2 },
  "failover": { "quotaCooldownSeconds": 300, "failureCooldownSeconds": 30 },
  "conversation": { "historyMessages": 20, "memoryResults": 5, "ocrAttachments": 2 }
}
```

這個例子要在 `.env` 設定 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`。每個 `id` 必須唯一，最多 5 條路線。用自架 API 可省略 `provider`，改填 `baseUrl`；如有金鑰，就填 `apiKeyEnv`。覆寫 preset 的 URL 時，預設金鑰不會送到其他地址。JSON 路線有值時取代單一 LLM 的環境設定；省略或留空時繼續用原設定。路線個別設定優先於 `modelDefaults`。兩者可調 `effort`、`controlEffort`、`reviewEffort`、`maxOutputTokens`、`controlMaxTokens`、`reviewMaxTokens`、`requestTimeoutMs`、`maxAttempts`、`tokenParameter` 和 `jsonMode`。

餘額或配額用完時，Bot 直接依順序試下一個已設定的路線。限流、服務故障、逾時及無法使用的回應也可切換；安全攔截或有效的審查拒絕會照常處理。配額、認證或模型找不到時預設冷卻 300 秒，暫時故障預設 30 秒，供應商回傳較長的 `Retry-After` 時會延長冷卻，最多 24 小時。冷卻到期後，下次請求可再嘗試優先路線。每條路線每階段最多一至兩次嘗試，備援呼叫也會使用該路線的配額，並在稽核留下路線 ID。

`conversation` 可調近期前文數（1–50）、一次向量檢索的結果上限（1–15）及每則訊息最多讀取的圖片數（1–5）。`rememberAllowedUserIds` 可開放指定 Discord 使用者匯入參考資料。SearXNG、OCR、手動資料匯入及其他 Bot 互聊皆可按需啟用。
