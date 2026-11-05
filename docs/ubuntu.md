# Ubuntu 24.04 LTS 部署

以單一 systemd 服務部署。Bot 透過 Discord Gateway 與 REST 對外連線。PostgreSQL 和 SearXNG 在同一台主機部署時，將兩者綁在本機。將資料庫目錄、Bot 的 StateDirectory 及備份放在有靜態加密的儲存空間，例如 LUKS 或雲端加密磁碟。

## 1. 準備套件與 PostgreSQL

安裝 Bun 1.3.3 或更新的相容版本到 `/usr/local/bin/bun`。安裝 PostgreSQL 16、pgvector 與 OCR 套件。apt 套件來源需包含 Universe。 [Bun 安裝文件](https://bun.sh/docs/installation) · [Ubuntu pgvector 套件](https://packages.ubuntu.com/noble/postgresql-16-pgvector)

```sh
sudo apt update
sudo apt install postgresql-16 postgresql-16-pgvector \
  tesseract-ocr tesseract-ocr-chi-tra tesseract-ocr-chi-sim tesseract-ocr-eng
sudo systemctl enable --now postgresql
sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d postgres
```

```sql
CREATE ROLE sennchan LOGIN;
\password sennchan
CREATE DATABASE discordsennchan OWNER sennchan;
\connect discordsennchan
CREATE EXTENSION IF NOT EXISTS vector;
\quit
```

驗證資料庫與 OCR 套件。

```sh
psql -X -h 127.0.0.1 -U sennchan -d discordsennchan -W -c "SELECT '[1,0]'::vector;"
tesseract --list-langs
```

## 2. 設定 Discord 與模型

1. 在 Discord Developer Portal 建立 Bot，開啟 **Message Content Intent**。先用測試伺服器安裝。邀請時使用 `bot` 與 `applications.commands` scopes，授予 View Channel、Read Message History 和 Send Messages。 [Discord Gateway](https://docs.discord.com/developers/events/gateway#message-content-intent)
2. 公開使用前，在 Developer Portal 填寫隱私政策並提供資料查詢、修改、刪除與違規通報入口。向成員說明頻道記憶會使用其他人的訊息、資料會保存至業務用途結束或提出清理請求，以及有哪些受託服務會收到資料。使用 NSFW 人設前，依 Discord 的年齡限制要求配置應用程式與測試頻道。 [Discord 開發者條款](https://support-dev.discord.com/hc/en-us/articles/8562894815383-Discord-Developer-Terms-of-Service) · [Discord 開發者政策](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy)
3. LLM 選擇支援 OpenAI 相容 `chat/completions` 和 JSON object mode 的模型。設定 `LLM_EFFORT` 時，供應商還須接受 `reasoning_effort`。Embedding 可選用相容 `embeddings` 的獨立本機或受託服務。兩者使用不同的 `BASE_URL`、`API_KEY`、`MODEL`、`EFFORT` 設定。沒有要求金鑰的本機 API 可將金鑰留空。使用受託服務時，選擇符合隱私政策且不會把 Discord 訊息用於訓練的服務。

## 3. 自架 SearXNG（選用）

裝好 Docker 後，依 SearXNG 的容器文件啟動本機服務並開啟 JSON。這個 Bot 使用搜尋結果摘要，搜尋引擎以免金鑰的公開來源為主。 [SearXNG 容器安裝](https://docs.searxng.org/admin/installation-docker.html) · [Hermes Agent 搜尋架構](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-search)

```sh
sudo install -d -m 0755 /etc/discordsennchan-searxng
search_secret="$(openssl rand -hex 32)"
sudo tee /etc/discordsennchan-searxng/settings.yml >/dev/null <<EOF_SEARCH
use_default_settings: true
server:
  secret_key: "$search_secret"
  limiter: false
search:
  formats: [html, json]
EOF_SEARCH
unset search_secret
sudo docker run -d --name sennchan-searxng --restart unless-stopped \
  -p 127.0.0.1:8888:8080 \
  -v /etc/discordsennchan-searxng:/etc/searxng \
  -v sennchan-searxng-cache:/var/cache/searxng \
  docker.io/searxng/searxng:latest
curl -fsS --get 'http://127.0.0.1:8888/search' --data-urlencode 'q=Ubuntu' --data 'format=json'
```

Bot 環境設定填入 `SEARXNG_URL=http://127.0.0.1:8888`。留空時仍可聊天。上游搜尋引擎可能限流，Bot 會記錄空結果與服務失敗。

## 4. 啟動服務

將專案 release 放進 `/opt/discordsennchan/releases/RELEASE_ID`，保留三份 Markdown 提示詞。專用帳號只需讀取 release 和相依套件。

```sh
getent passwd sennchan >/dev/null || \
  sudo useradd --system --user-group --home-dir /var/lib/discordsennchan --shell /usr/sbin/nologin sennchan
sudo install -d -m 0700 /etc/discordsennchan
release=/opt/discordsennchan/releases/RELEASE_ID
cd "$release"
/usr/local/bin/bun install --frozen-lockfile --ignore-scripts
/usr/local/bin/bun run check

sudo test -e /etc/discordsennchan/bot.env || \
  sudo install -o root -g root -m 0600 .env.example /etc/discordsennchan/bot.env
sudoedit /etc/discordsennchan/bot.env
```

填寫 `DISCORD_TOKEN`、`DISCORD_TEST_GUILD_ID`、`DATABASE_URL`、模型設定及 `PRIVACY_POLICY_URL`。對 `DATABASE_URL` 內的密碼保留 URI 百分比編碼。單機之外的模型與 PostgreSQL 連線應使用 TLS。

推理控制更新後，既有 `LLM_EFFORT` 只用於聊天生成。請依 [推理與失敗復原](../README.md#推理與失敗復原) 檢查環境檔：建議起始值為 `LLM_CONTROL_EFFORT=none`、`LLM_CONTROL_MAX_TOKENS=1024`、`LLM_REVIEW_EFFORT=low`、`LLM_REVIEW_MAX_TOKENS=2048`、`LLM_MAX_OUTPUT_TOKENS=4096`、`LLM_TIMEOUT_MS=90000`、`LLM_MAX_ATTEMPTS=2`。原本明確填入的 512／2048 不會被程式自動覆寫；審查現在使用獨立的 `LLM_REVIEW_MAX_TOKENS`。供應商不接受推理參數時，將三個 effort 設成 `provider`。這次更新不需要新增資料庫遷移。

```sh
run_release() {
  sudo systemd-run --quiet --wait --pipe --collect \
    -p User=sennchan -p Group=sennchan -p UMask=0077 \
    -p StateDirectory=discordsennchan -p CacheDirectory=discordsennchan \
    -p EnvironmentFile=/etc/discordsennchan/bot.env \
    -p "WorkingDirectory=$release" \
    -- /usr/local/bin/bun "$@"
}
run_release run db:migrate
run_release run commands:deploy --scope guild --dry-run
run_release run commands:deploy --scope guild

sudo ln -sfnT "$release" /opt/discordsennchan/current
sudo install -m 0644 "$release/deploy/systemd.service" /etc/systemd/system/discordsennchan.service
sudo systemd-analyze verify /etc/systemd/system/discordsennchan.service
sudo systemctl daemon-reload
sudo systemctl enable --now discordsennchan
sudo systemctl status discordsennchan --no-pager
sudo journalctl -u discordsennchan -n 50 --no-pager
```

在測試伺服器驗收後，可執行 `run_release run commands:deploy --scope global`。以一般成員和具備「管理頻道」權限的成員分別測試 `/install` 與 `/uninstall`。重複執行兩個指令，確認每次都有稽核紀錄。以一般成員測試 `/help` 的簡介及最下方網站連結，並確認 `/author` 僅回覆 `https://gary05cx.com/`。執行 `/uninstall` 後，確認頻道回到提及或 Reply 才觸發的模式。另測試多人前文與靜默判斷、繁中和粵語回覆、OCR、搜尋，以及年齡限制頻道的審查。使用測試模型或無害的預設拒絕樣本來核對審查與逾時路徑。

更新時先準備新 release，執行型別檢查與測試，備份 PostgreSQL，停止 Bot，遷移後再切換 `current` 並啟動。新增指令時，請在已使用的註冊範圍重跑 `commands:deploy`。若須回滾且資料庫 schema 與舊版相容，將 `current` 指回上一版後重啟。schema 不相容時，依變更版本的回滾流程恢復備份。

## 5. 稽核與資料維護

多 Bot 的設定與額度請見 [README](../README.md#多隻-bot-共用頻道)。更新到支援互聊的版本時，先停止服務、備份並執行 `db:migrate`；第 007 號遷移新增發話者 bot 標記、佔位完成狀態和持久額度。請在 BigFatFish、Kurone、SennChan 三個資料庫分別執行遷移。既有 `.env` 可新增 `PEER_BOT_IDS` 和各項額度；留空的白名單維持不互聊。

`messages.author_is_bot` 區分真人與 bot。`peer_turn_claims` 保存每次獲准評估的真人訊息 ID 與時間；`audit_events` 的 `peer_gate` 會記錄放行或略過原因，例如 `peer_turn_limit`、`peer_cooldown`、`peer_no_recent_human`。限制會先於任何付費模型呼叫，略過結果也會保存至 `turn_log`。資料清理時刪除輪次或真人訊息會連帶移除額度紀錄。

`/usage` 會加總資料庫中與目前 `LLM_MODEL` 相符的用量，涵蓋重啟前仍留存的紀錄。`LLM_BASE_URL=https://pass.wafer.ai/v1` 時，指令透過 Wafer 模型目錄讀取現行費率，依一般輸入、快取輸入和輸出 token 分別估算美元費用。其他模型、embedding、未留下用量的請求及已清除的紀錄都不納入估算。歷史紀錄只有模型 ID，同名模型若曾透過其他供應商使用，也會套用現行 Wafer 費率。 [Wafer 模型目錄](https://docs.wafer.ai/serverless/models#pricing) · [Wafer 計費文件](https://docs.wafer.ai/serverless/usage#how-requests-are-billed)

未安裝或已 `/uninstall` 的頻道不會持續記錄一般訊息，真人提及或回覆 Bot 時才保存該次對話。每次真人直接呼叫都會向 Discord 讀取最近最多 20 則前文，實際使用的前文仍保存於 `messages`，即使資料庫已有 20 則舊紀錄也會更新。已安裝頻道維持持續記錄與自動回覆。這項變更不清除既有資料，也不需要新增資料庫遷移；更新程式並重啟服務後生效。

`turn_log` 是一張實體橫表，每則進入處理流程的訊息一列，包含已安裝頻道中略過回覆的訊息，以及未安裝頻道中真人明確提及或回覆 Bot 的訊息。按需讀取的前文不會另外建立輪次。用伺服器、頻道和收訊時的安裝狀態篩選。收訊時建立紀錄，處理結束或中斷時彙整前文、用量、來源和工具，送達後寫入送達結果。

```sql
SELECT *
FROM turn_log
WHERE guild_id = '<SERVER_ID>' AND channel_id = '<CHANNEL_ID>'
  AND installed_at_receipt IS TRUE
ORDER BY logged_at DESC
LIMIT 50;
```

| 資料 | 欄位 |
| --- | --- |
| 收訊時間與身分 | `message_created_at`、`logged_at`、`guild_id`、`channel_id`、`author_id`、`user_nickname`、`message_id`。有伺服器暱稱時使用暱稱，否則使用 Discord 顯示名稱 |
| 輸入與前文 | `input_text`、`context_text`、`context_message_ids`。前文依模型收到的順序呈現，包含該輪提供的 OCR 文字 |
| 決策與審查 | `reply_accepted`、`reply_reason`、`processing_outcome`，以及 `input_review_*`、`output_review_*`。略過與審查拒絕分開，未定案或執行失敗時 `reply_accepted` 為 `NULL` |
| Token | `llm_input_tokens`、`llm_cached_input_tokens`、`llm_uncached_input_tokens`、`llm_output_tokens`、`llm_reasoning_tokens`、`llm_total_tokens`，另有決策、審查、搜尋判斷、生成和 embedding 的欄位 |
| 回覆 | `prepared_reply`、`delivered_reply`、`delivery_outcome`、`delivery_reason`。拒絕文案也可能成功送出 |
| 推理、來源與工具 | `generation_reasoning`、`search_source_urls`、`search_source_titles`、`search_source_snippets`、`model_reported_source_urls`，以及 `tool_names`、`tool_arguments`、`tool_outcomes`、`tool_started_at` |

Token 欄位加總供應商提供的數值，缺少整個指標時保留 `NULL`。供應商省略總量時，若能從已回傳的用量算出，會補上總量。推理 token 是輸出 token 的子集。來源與工具的各組陣列各自按相同順序排列。工具欄涵蓋實際啟動的網路搜尋、OCR、Discord 前文擷取、記憶檢索流程和 embedding。來源另標出模型自行回報採用的網址。推理只取供應商回傳的文字，Discord 只送出公開回覆。這張表及下列明細應由授權管理員在受控環境內查閱。

```sql
SELECT sequence, created_at, stage, outcome
FROM audit_events WHERE turn_id = '<MESSAGE_ID>' ORDER BY sequence;

SELECT stage, reasoning
FROM audit_model_reasoning WHERE turn_id = '<MESSAGE_ID>' ORDER BY sequence, path;

SELECT source_index, title, url, snippet, model_reported_used
FROM audit_search_sources WHERE turn_id = '<MESSAGE_ID>' ORDER BY sequence, source_index;
```

更新前依上節流程停止 Bot 並備份資料庫，再執行 `bun run db:migrate`。腳本按版本執行第 004 號和第 005 號遷移，把舊的訊息快照與稽核負載拆成有型別的欄位，並用原始模型請求和稽核紀錄回填 `turn_log`。舊紀錄缺少的欄位可保留 `NULL`。舊審查拒絕若只有判定，會顯示通用拒絕代碼。版本已套用時，重跑腳本會跳過該版本。

`command_log` 每個 Bot 收到的 slash command 一列，包含 `/install`、`/uninstall`、`/help`、`/author` 和 `/usage`。用 `outcome` 和 `result_code` 查詢成功、設定已是所需狀態、權限拒絕、用量為空或執行失敗。安裝指令的 `setting_changed` 與 `installed_after` 分別記錄是否改變設定及執行後的狀態。`occurred_at` 是 Discord 互動時間，`completed_at` 是 Bot 確定處理結果的時間。

```sql
SELECT occurred_at, completed_at, guild_id, channel_id, actor_id, user_nickname,
       command_name, outcome, result_code, setting_changed, installed_after,
       reply_text, reply_status, interaction_id
FROM command_log
WHERE guild_id = '<GUILD_ID>' AND channel_id = '<CHANNEL_ID>'
ORDER BY occurred_at DESC
LIMIT 50;
```

`reply_text` 是送出前記下的回覆文字。`reply_status = 'sent'` 表示 Discord 已確認送出，`failed` 表示 Discord 明確拒絕，`unknown` 表示無法確認送達。第 006 號遷移會從 `channel_installation_events` 回填既有安裝紀錄，當時未保存的暱稱、回覆和送達狀態保留 `NULL`。Bot 重啟後會補記已寫入安裝歷史的設定結果，並將其餘尚未定案的指令標記為 `interrupted`。這張表包含只有執行者可見的指令回覆，應由授權管理員查閱。

`journalctl` 顯示服務狀態與錯誤代碼。PostgreSQL 暫停時，已收到的事件保存在 `/var/lib/discordsennchan/inbox`，復原後依序入庫。佇列上限為 256 MiB，保留其中 16 MiB 給正在處理的稽核。監控磁碟容量、`journal_full`、`journal_flush_failed` 和 `delivery_unknown`。Bot 離線期間以 Discord 實際補送的事件為準。回覆時也會在權限允許下按需讀取近期前文。

資料由管理員按用途和請求清理。若要整個清理受影響頻道，先停止服務並檢查佇列是否已補存。佇列仍有檔案時，先修復 PostgreSQL，再於服務停止時執行：

```sh
sudo systemctl stop discordsennchan
run_release -e 'process.env.SPOOL_DIR = "/var/lib/discordsennchan/inbox"; await import("./scripts/replay-journal.ts")'
```

依使用者 ID、訊息 ID 或指令互動 ID 核對 `messages`、`audit_events` 和 `command_log`，確認要清除的頻道。以下做法會移除該頻道所有對話與稽核，包含其他人的對話及引用的前文。請在交易內先驗證頻道 ID 和影響範圍。刪除 `channels` 也會移除 `/install` 設定。

```sql
BEGIN;
DELETE FROM command_log WHERE channel_id = '<CHANNEL_ID>';
DELETE FROM turns WHERE channel_id = '<CHANNEL_ID>';
DELETE FROM messages WHERE channel_id = '<CHANNEL_ID>';
DELETE FROM channels WHERE id = '<CHANNEL_ID>';
COMMIT;
```

刪除輪次會連帶移除 `turn_log`、前文快照、模型輸出和搜尋來源。刪除訊息會連帶移除向量。依同一刪除請求處理已發到 Discord 的回覆及加密備份，並記下備份還原時必須重套的刪除。確認待刪歷史訊息已在 Discord 上刪除，或維持 Bot 對該頻道的讀取停用，避免按需讀取時重新匯入。更新或停用第三方受託服務時，依隱私政策處理其留存資料。
