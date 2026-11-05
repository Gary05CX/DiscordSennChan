# DiscordSennChan

在 Discord 伺服器文字頻道聊天的溫和有禮、語氣柔和的小千。直接提及或回覆 Bot 可以呼叫它。管理員執行 `/install` 後，Bot 也會看同頻道的近期對話，自行決定何時回覆。

- 所有成員可用 `/help` 查看簡介、使用方式及 [Bot 網站](https://ai-discord-bot.gary05cx.com/)，或用 `/author` 取得 [作者網站](https://gary05cx.com/)。
- 未執行 `/install` 或已執行 `/uninstall` 的頻道，平常不記錄訊息。只有真人提及或回覆 Bot 時，才保存該次對話、向 Discord 讀取最近最多 20 則訊息作為前文，並保存實際使用的前文與處理紀錄。每次呼叫都會更新近期前文。
- 管理員可用 `/uninstall` 關閉頻道的持續記錄與自動回覆，改為提及或回覆 Bot 才觸發。先前的聊天紀錄仍保留並可用於前文。
- 具備「管理伺服器」權限的成員可用 `/usage` 私下查詢小千在所有伺服器的累積美元費用。使用 Wafer Serverless 時，會按帳戶現行費率估算。
- 一般頻道使用小千人設，年齡限制頻道對輸入和候選回覆各做一次審查。
- PostgreSQL 保存對話、實際前文和處理記錄。`turn_log` 每則進入處理流程的訊息一列，彙整決策、用量、回覆、來源和工具；按需讀取的前文保存於 `messages`。可選用 pgvector 語意檢索補充較早的同頻道訊息。
- `command_log` 每個 slash command 一列，記錄執行者、位置、時間、結果及回覆送達狀態。
- 網路搜尋使用自架 SearXNG。圖片在本機以 Tesseract 讀取繁中、簡中和英文文字。

預設使用 Wafer `Qwen3.8-27B`，`LLM_EFFORT=none`；可在 `.env` 調整。`/usage` 只加總目前設定的模型用量，並透過 Wafer 模型目錄讀取帳戶現行費率，分開計算一般輸入、快取輸入和輸出；顯示的是美元估算，並非歷史帳單。費率以 [Wafer 官方模型目錄](https://docs.wafer.ai/serverless/models#pricing) 為準。

## 開始使用

先在 PostgreSQL 啟用 `vector`，再把 `.env.example` 複製成 `.env`，填入資料庫、Discord 和 LLM 設定。開發時可在測試伺服器註冊 `/install`、`/uninstall`、`/help`、`/author` 和 `/usage`。

```sh
bun install --frozen-lockfile --ignore-scripts
bun run db:migrate
bun run commands:deploy --scope guild
bun run dev
```

用 `bun run check` 執行型別檢查與測試。要連真實 PostgreSQL 測試，將 `TEST_DATABASE_URL` 指向已啟用 `vector` 的專用測試資料庫，並以可建立 schema 的帳號執行 `bun test`。測試會自行建立及刪除一個臨時 schema。

正式安裝、服務維護和資料清理請見 [Ubuntu 24.04 LTS 部署](docs/ubuntu.md)。

## 多隻 Bot 共用頻道

三隻各自使用獨立的 Discord application、資料庫、環境設定、spool 目錄和 systemd 服務。讓每隻 Bot 在目標頻道各自執行 `/install`（Discord 的指令選單會顯示所屬 application）。各 Bot 獨立判斷是否回答真人，所以同一個問題可以同時由多隻回答，沒有搶答鎖。

在每隻 Bot 的 `PEER_BOT_IDS` 填入另外兩隻的 Discord **使用者 ID**，以逗號分隔。這會讓它們看見彼此的完成回覆作為前文；其他 bot 和 webhook 不會觸發互聊。留空時停用。它們可以共用同一個本機 SearXNG，但不要共用資料庫或 spool。

預設每隻 Bot 在每個頻道、每則真人訊息後，最多**評估一次**其他 Bot 的訊息，頻道內另有 60 秒冷卻，而且 120 秒內必須有真人訊息。略過、失敗和審查拒絕也會消耗該次評估，不會重試燒 token。額度會存在 PostgreSQL，重啟後仍有效；超額時在組前文、embedding、OCR 和 LLM 前直接停止。三隻都使用預設值時，一則真人訊息最多帶來三次普通回覆和三次 bot 互聊評估；評估可能保持沉默。

可用 `PEER_MAX_TURNS_PER_HUMAN`（0–3，0 關閉互聊）、`PEER_COOLDOWN_SECONDS`（1–3600）、`PEER_HUMAN_WINDOW_SECONDS`（1–600）調整。真人直接提及或回覆 Bot 仍必須回答；Bot 的提及和回覆都受上述限制，且只在已安裝頻道處理。已安裝頻道的 `Thinking` 佔位會記錄但不觸發，編輯成正式答案後才評估一次。已安裝頻道中未觸發回覆的真人與白名單 bot 訊息也會保存；未安裝頻道的白名單 bot 訊息不會單獨記錄或觸發，仍可能在真人呼叫時作為前文讀取。

人格仍由 `systemPrompt.md` 和 `system18Prompt.md` 提供。共用程式補上臺灣繁中／香港粵語選擇、發話者辨識和克制互聊的提示。

## 推理與失敗復原

各階段分別控制推理，避免聊天用的高推理設定耗盡插話判斷或審查的輸出額度。以下都是程式自訂預設值；環境變數有設定時會覆寫。

| 階段 | 推理設定 | 每次請求輸出上限 | 逾時上限 |
| --- | --- | --- | --- |
| 插話判斷、搜尋許可 | `LLM_CONTROL_EFFORT=none` | `LLM_CONTROL_MAX_TOKENS=1024` | 30 秒 |
| 輸入、輸出審查 | `LLM_REVIEW_EFFORT=low` | `LLM_REVIEW_MAX_TOKENS=2048` | 60 秒 |
| 草稿、正式回答 | `LLM_EFFORT=low` | `LLM_MAX_OUTPUT_TOKENS=4096` | `LLM_TIMEOUT_MS=90000`，預設 90 秒 |

`LLM_TIMEOUT_MS` 是各階段的共同逾時天花板，調低時判斷與審查也會跟著調低。Token 上限包含供應商計入的推理與正文。`LLM_EFFORT=high` 只影響草稿與回答，不影響控制或審查。供應商不支援 `reasoning_effort` 時，將對應的 effort 設成 `provider` 以省略該參數。

每階段由 `LLM_MAX_ATTEMPTS` 限制為一至兩次請求，預設兩次。截斷或格式不符時，使用原始前文重新要求簡短的完整 JSON，生成及審查的高推理降為 `low`，插話／搜尋判斷降為 `none`；每次仍遵守原有 token 上限。`429`、`5xx`、逾時和網路故障也最多重試一次，與格式重試共用兩次總額度。`Retry-After` 超過 5 秒時直接記錄失敗，不提早重試或長時間佔住 worker；其他 `4xx` 不重試。

只有草稿或回答可取回輸出開頭已完整閉合、且通過欄位驗證的 JSON 物件，捨棄其後的異常續寫；不補字、不猜測半截 JSON，也不從前置推理文字中擷取。審查、插話與搜尋許可必須正常結束並通過完整 JSON 驗證。復原後的回答仍會經過公開文字清理及 NSFW 輸出審查。

每次模型請求前（包含重試）都重新確認頻道範圍及安裝狀態。所有嘗試的請求、原始回應、推理與用量都保留；`invalid`、`retry`、`recovered` 事件附上原因與次數。HTTP 失敗另保存供應商錯誤正文、request ID 與重試等待時間，`/usage` 會計入每次已回傳的用量。此流程沒有新增對話摘要 compact。
