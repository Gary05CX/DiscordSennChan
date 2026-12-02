package bot

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/events"
	"github.com/disgoorg/disgo/rest"
	"github.com/disgoorg/omit"
)

func catalog(global bool, settings ...catchupConfig) []discord.ApplicationCommandCreate {
	c := defaultCatchup()
	if len(settings) > 0 {
		c = settings[0]
	}
	makeCommand := func(name, description string) discord.SlashCommandCreate {
		c := discord.SlashCommandCreate{Name: name, Description: description}
		if global {
			c.IntegrationTypes = []discord.ApplicationIntegrationType{discord.ApplicationIntegrationTypeGuildInstall}
			c.Contexts = []discord.InteractionContextType{discord.InteractionContextTypeGuild}
		}
		return c
	}
	install := makeCommand("install", "開啟本頻道的聊天記憶與自動回覆")
	uninstall := makeCommand("uninstall", "關閉本頻道的自動回覆，改用提及或回覆 Bot")
	install.DefaultMemberPermissions = omit.NewPtr(discord.PermissionManageChannels)
	uninstall.DefaultMemberPermissions = install.DefaultMemberPermissions
	remember := makeCommand("remember", "白名單使用者寫入參考資料，支援私訊")
	if global {
		remember.Contexts = append(remember.Contexts, discord.InteractionContextTypeBotDM)
	}
	remember.DefaultMemberPermissions = omit.NewNilPtr[discord.Permissions]()
	remember.Options = []discord.ApplicationCommandOption{discord.ApplicationCommandOptionString{
		Name: "content", Description: "要保存的參考資料，最多 6000 字元", Required: true, MinLength: ptr(1), MaxLength: ptr(6000),
	}}
	usage := makeCommand("usage", usageDescription)
	usage.DefaultMemberPermissions = omit.NewNilPtr[discord.Permissions]()
	cmds := []discord.ApplicationCommandCreate{install, uninstall, remember,
		makeCommand("help", "查看 Bot 簡介與使用方式"), makeCommand("author", "查看作者網站"), usage}
	if c.Enabled {
		description := fmt.Sprintf("整理你上次發言後頻道的懶人包（最多 %d 小時）", c.MaxHours)
		catchup := makeCommand("catchup", description)
		catchup.NameLocalizations = map[discord.Locale]string{discord.LocaleChineseTW: "懶人包"}
		catchup.DescriptionLocalizations = map[discord.Locale]string{discord.LocaleChineseTW: description}
		catchup.Options = []discord.ApplicationCommandOption{discord.ApplicationCommandOptionInt{
			Name: "hours", Description: "改為整理最近幾小時，忽略上次發言時間", MinValue: ptr(1), MaxValue: ptr(c.MaxHours),
		}}
		cmds = append(cmds, catchup)
	}
	return cmds
}
func result(outcome, code, reply string) CommandResult {
	return CommandResult{Outcome: outcome, Code: code, Reply: ptr(reply)}
}
func groupDigits(s string) string {
	dot := strings.IndexByte(s, '.')
	if dot < 0 {
		dot = len(s)
	}
	for i := dot - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}
func money(n float64) string {
	s := strconv.FormatFloat(n, 'f', 10, 64)
	if i := strings.IndexByte(s, '.'); i >= 0 {
		for len(s) > i+3 && strings.HasSuffix(s, "0") {
			s = s[:len(s)-1]
		}
	}
	return groupDigits(s)
}
func tokens(n float64) string {
	return groupDigits(strconv.FormatFloat(math.Round(n), 'f', 0, 64))
}
func (a *application) usage(ctx context.Context) CommandResult {
	lines := []string{}
	for _, m := range a.cfg.Routes {
		u, err := a.store.usage(ctx, m, len(a.cfg.Routes) == 1)
		if err != nil {
			return result("failed", "usage_unavailable", "暫時無法查詢模型用量，請稍後再試。")
		}
		if u.Matched == 0 {
			continue
		}
		rates := waferPrices(ctx, a.http, m)
		var cost *float64
		if rates != nil && rates.Input != nil && rates.Output != nil && (u.Cached == 0 || rates.Cache != nil) {
			cost = ptr((u.Uncached**rates.Input + u.Cached*val(rates.Cache) + u.Output**rates.Output) / 1_000_000)
		}
		if len(a.cfg.Routes) == 1 {
			if cost != nil {
				return result("succeeded", "estimate_returned", "累積費用估算：US$"+money(*cost))
			}
			if strings.TrimRight(m.BaseURL, "/") == "https://pass.wafer.ai/v1" {
				return result("failed", "pricing_unavailable", "暫時無法取得適用的 Wafer 費率。")
			}
		}
		line := fmt.Sprintf("%s：輸入 %s／輸出 %s tokens", first(m.RouteID, m.Model), tokens(u.Uncached+u.Cached), tokens(u.Output))
		if cost != nil {
			line += "，估算 US$" + money(*cost)
		}
		lines = append(lines, line)
	}
	if len(lines) == 0 {
		return result("no_data", "no_usage", "目前沒有可估算的用量。")
	}
	return result("succeeded", "usage_returned", strings.Join(lines, "\n"))
}
func splitMemory(text string) []string {
	runes := []rune(strings.TrimSpace(text))
	chunks := []string{}
	for start := 0; start < len(runes); start += 600 {
		end := min(len(runes), start+700)
		s := strings.TrimSpace(string(runes[start:end]))
		if s != "" {
			chunks = append(chunks, s)
		}
		if end == len(runes) {
			break
		}
	}
	return chunks
}
func (a *application) writeMemory(ctx context.Context, i Invocation, ch *Observation) (CommandResult, error) {
	if !a.cfg.Allowed[i.ActorID] {
		return result("denied", "memory_user_not_allowed", "你沒有寫入參考資料的權限。"), nil
	}
	text := strings.TrimSpace(val(i.Input))
	if text == "" || utf16Len(text) > 6000 {
		return result("failed", "invalid_memory_content", "請提供 1 至 6000 字元的參考資料。"), nil
	}
	if a.embed == nil {
		return result("failed", "embedding_disabled", "目前未啟用向量記憶，請聯絡維護者。"), nil
	}
	record := func(e Audit) error {
		return a.journal.commit(ctx, Entry{Kind: "command_audit", InteractionID: i.ID, Event: &e})
	}
	chunks := splitMemory(text)
	if err := record(Audit{Stage: "memory_write", Outcome: "started", Data: Fields{"chunkCount": len(chunks)}}); err != nil {
		return CommandResult{}, err
	}
	var n *int
	var failure error
	write := func() error {
		var scope *Scope
		if ch != nil {
			s, err := a.store.memoryScope(ctx, *ch)
			if err != nil {
				return err
			}
			if s.Adult != ch.Adult {
				return nil
			}
			scope = &s
		}
		vectors, err := a.embed.encode(ctx, chunks, record)
		if err != nil {
			return err
		}
		n, err = a.store.remember(ctx, scope, i, a.embed.key, chunks, vectors)
		return err
	}
	failure = write()
	if failure != nil {
		var j *journalError
		if errors.As(failure, &j) || ctx.Err() != nil {
			return CommandResult{}, failure
		}
		var m *modelError
		reason := "storage_failed"
		if errors.As(failure, &m) {
			reason = "embedding_failed"
		}
		return result("failed", "memory_write_failed", "參考資料寫入失敗，請稍後再試。"),
			record(Audit{Stage: "memory_write", Outcome: "failed", Data: Fields{"reason": reason}})
	}
	if n == nil {
		return result("failed", "memory_scope_changed", "頻道狀態已變更，請重新執行指令。"),
			record(Audit{Stage: "memory_write", Outcome: "failed", Data: Fields{"reason": "channel_scope_changed"}})
	}
	reply := fmt.Sprintf("已寫入 %d 段參考資料。本頻道之後的回答可檢索這些資料。", *n)
	if ch == nil {
		reply = fmt.Sprintf("已寫入 %d 段共用參考資料，可供這隻 Bot 在各頻道回答時檢索。", *n)
	}
	return result("succeeded", "memory_stored", reply),
		record(Audit{Stage: "memory_write", Outcome: "received", Data: Fields{"chunkCount": *n, "modelKey": a.embed.key}})
}

type interactionWork struct {
	event          *events.ApplicationCommandInteractionCreate
	i              Invocation
	channel        *Observation
	isBotDM        bool
	deferred       bool
	allowedInstall bool
	canInstall     bool
	canRemember    bool
	canCatchup     bool
	hours          int
	previous       <-chan struct{}
}

func (a *application) commandChannel(ctx context.Context, o *Observation, uninstall bool) (*Observation, error) {
	channel, err := a.gateway.channel(ctx, sid(o.ChannelID))
	if err == nil {
		current := regularChannel(channel, nowISO())
		if current == nil || current.GuildID != o.GuildID {
			return nil, errors.New("command channel changed")
		}
		return current, nil
	}
	if !uninstall || rejected(err) == nil {
		return nil, err
	}
	// Users can turn off an existing installation after revoking the
	// bot's ability to inspect the channel. Preserve the last known scope.
	known := *o
	var observed time.Time
	err = a.store.db.QueryRowContext(ctx,
		"SELECT adult, observed_at FROM channels WHERE id = $1 AND guild_id = $2",
		o.ChannelID, o.GuildID).Scan(&known.Adult, &observed)
	if errors.Is(err, sql.ErrNoRows) {
		return o, nil
	}
	known.ObservedAt = iso(observed)
	return &known, err
}

func (a *application) command(ctx context.Context, w interactionWork) error {
	i := w.i
	if err := a.journal.append(Entry{Kind: "command_received", Invocation: &i}); err != nil {
		return err
	}
	complete := func(r CommandResult) error {
		return a.journal.append(Entry{Kind: "command_result", InteractionID: i.ID, CompletedAt: nowISO(), Result: &r})
	}
	var r CommandResult
	var err error
	ack := func() error {
		err := w.event.DeferCreateMessage(i.Name != "catchup" && i.GuildID != nil, rest.WithCtx(ctx))
		w.deferred = err == nil
		return err
	}
	switch i.Name {
	case "catchup":
		if r = a.catchupCheck(w); r.Code == "" {
			if err = ack(); err == nil {
				r, err = a.runCatchup(ctx, w)
			}
		}
	case "install", "uninstall":
		switch {
		case w.channel == nil:
			r = result("denied", "guild_text_required", "請由具備管理頻道權限的成員在伺服器文字頻道執行。")
		case !w.allowedInstall:
			r = result("denied", "missing_manage_channels", "請由具備管理頻道權限的成員在伺服器文字頻道執行。")
		case i.Name == "install" && !w.canInstall:
			r = result("denied", "missing_bot_permissions", "請先授予 Bot 檢視頻道、發送訊息及讀取訊息歷史的權限。")
		default:
			if err = ack(); err == nil {
				if w.previous != nil {
					select {
					case <-w.previous:
					case <-ctx.Done():
						return ctx.Err()
					}
				}
				var value Installation
				var scope *Observation
				scope, err = a.commandChannel(ctx, w.channel, i.Name == "uninstall")
				if err == nil {
					value, err = a.store.changeInstallation(ctx, *scope, i.Name, i)
				}
				if err != nil {
					err = nil
					r = result("failed", "installation_storage_failed", "暫時無法儲存頻道設定，請稍後再試。")
				} else {
					a.setInstalled(w.channel.ChannelID, value.Enabled)
					status, code := "no_change", "settings_unchanged"
					if value.Changed {
						status, code = "succeeded", "settings_changed"
					}
					msg := "本頻道的自動回覆已關閉。你仍可提及或回覆 Bot 來呼叫它。"
					if value.Changed {
						msg = "已關閉本頻道的自動回覆。你仍可提及或回覆 Bot 來呼叫它。"
					}
					if value.Enabled {
						msg = "本頻道已啟用聊天記憶與自動回覆。頻道訊息會保存並用於聊天前文。"
						if value.Changed {
							msg = "已啟用聊天記憶與自動回覆。頻道訊息會保存並用於聊天前文。"
						}
						if a.cfg.PrivacyURL != "" {
							msg += " 隱私政策與資料申請方式：" + a.cfg.PrivacyURL
						}
					}
					r = result(status, code, msg)
					r.Installation = &value
				}
			}
		}
	case "usage":
		if i.GuildID == nil {
			r = result("denied", "guild_required", "請在伺服器內執行 `/usage`。")
		} else if err = ack(); err == nil {
			r = a.usage(ctx)
		}
	case "remember":
		switch {
		case !a.cfg.Allowed[i.ActorID]:
			r = result("denied", "memory_user_not_allowed", "你沒有寫入參考資料的權限。")
		case i.GuildID != nil && w.channel == nil || i.GuildID == nil && !w.isBotDM:
			r = result("denied", "memory_channel_unsupported", "請在伺服器文字頻道或 Bot 私訊使用。")
		case i.GuildID != nil && !w.canRemember:
			r = result("denied", "missing_bot_permissions", "請先授予 Bot 檢視頻道的權限。")
		default:
			if err = ack(); err == nil {
				if w.channel != nil {
					w.channel, err = a.commandChannel(ctx, w.channel, false)
				}
				if err != nil {
					r = result("failed", "memory_scope_changed", "頻道狀態已變更，請重新執行指令。")
					err = nil
				} else {
					r, err = a.writeMemory(ctx, i, w.channel)
				}
			}
		}
	case "help":
		r = result("succeeded", "help_returned", profileHelp)
	case "author":
		r = result("succeeded", "author_returned", "https://gary05cx.com/")
	default:
		r = CommandResult{Outcome: "ignored", Code: "unsupported_command"}
	}
	if err != nil {
		if failure := complete(CommandResult{Outcome: "failed", Code: "command_execution_failed"}); failure != nil {
			return failure
		}
		return err
	}
	if err := complete(r); err != nil {
		return err
	}
	reply := first(r.Public, val(r.Reply))
	if reply == "" {
		return nil
	}
	e := w.event
	if w.deferred {
		_, err = a.client.Rest.UpdateInteractionResponse(e.ApplicationID(), e.Token(), discord.NewMessageUpdate().WithContent(reply).WithAllowedMentions(noMentions()), rest.WithCtx(ctx))
	} else {
		err = e.CreateMessage(discord.NewMessageCreate().WithContent(reply).WithAllowedMentions(noMentions()).WithEphemeral(i.Name != "catchup" && i.GuildID != nil), rest.WithCtx(ctx))
	}
	return a.logCommandReply(i.ID, err)
}
func (a *application) logCommandReply(id string, err error) error {
	status := "sent"
	if err != nil {
		status = "unknown"
		if rejected(err) != nil {
			status = "failed"
		}
	}
	if e := a.journal.append(Entry{Kind: "command_reply", InteractionID: id, Status: status}); e != nil {
		return e
	}
	return err
}
func (a *application) dm(ctx context.Context, m discord.Message) error {
	name := m.Author.EffectiveName()
	i := Invocation{ID: "dm:" + m.ID.String(), ChannelID: ptr(m.ChannelID.String()), ActorID: m.Author.ID.String(),
		Nickname: name, Name: "remember", At: iso(m.ID.Time()), Input: ptr(m.Content)}
	if err := a.journal.append(Entry{Kind: "command_received", Invocation: &i}); err != nil {
		return err
	}
	r, err := a.writeMemory(ctx, i, nil)
	if err != nil {
		r = CommandResult{Outcome: "failed", Code: "command_execution_failed"}
	}
	if e := a.journal.append(Entry{Kind: "command_result", InteractionID: i.ID, CompletedAt: nowISO(), Result: &r}); e != nil {
		return e
	}
	if err != nil || r.Reply == nil {
		return err
	}
	_, err = a.client.Rest.CreateMessage(m.ChannelID, discord.MessageCreate{Content: *r.Reply, AllowedMentions: noMentions(),
		MessageReference: &discord.MessageReference{MessageID: &m.ID, FailIfNotExists: true}}, rest.WithCtx(ctx))
	return a.logCommandReply(i.ID, err)
}
