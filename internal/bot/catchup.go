package bot

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/disgoorg/disgo/discord"
)

type historyPager interface {
	historyPage(context.Context, string, string, int) ([]discord.Message, error)
}
type catchupStore interface {
	memoryScope(context.Context, Observation) (Scope, error)
	saveContext(context.Context, Turn, []Message) error
}

type catchupGuards struct {
	mu       sync.Mutex
	users    map[string]time.Time
	channels map[string]bool
	runs     map[string][]time.Time
	active   int
}

func (g *catchupGuards) begin(c catchupConfig, user, channel string, now time.Time) (string, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.users == nil {
		g.users, g.channels, g.runs = map[string]time.Time{}, map[string]bool{}, map[string][]time.Time{}
	}
	for id, at := range g.users {
		if !now.Before(at.Add(time.Duration(c.CooldownSeconds) * time.Second)) {
			delete(g.users, id)
		}
	}
	for id, runs := range g.runs {
		runs = slices.DeleteFunc(runs, func(t time.Time) bool { return !t.After(now.Add(-time.Hour)) })
		if len(runs) == 0 {
			delete(g.runs, id)
		} else {
			g.runs[id] = runs
		}
	}
	if g.channels[channel] || g.active >= c.MaxConcurrent {
		return "catchup_busy", nil
	}
	if _, ok := g.users[user]; ok {
		return "catchup_cooldown", nil
	}
	if len(g.runs[channel]) >= c.MaxRunsPerChannelPerHour {
		return "catchup_busy", nil
	}
	g.users[user], g.channels[channel] = now, true
	g.runs[channel] = append(g.runs[channel], now)
	g.active++
	return "", sync.OnceFunc(func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		delete(g.channels, channel)
		g.active--
	})
}

func catchupPermissions(member, app discord.Permissions) bool {
	return member.Has(discord.PermissionViewChannel, discord.PermissionReadMessageHistory) &&
		app.Has(discord.PermissionViewChannel, discord.PermissionReadMessageHistory)
}
func catchupResult(code, text string) CommandResult {
	return CommandResult{Outcome: "succeeded", Code: code, Public: text}
}
func catchupDenied(code, text string) CommandResult {
	r := catchupResult(code, text)
	r.Outcome = "denied"
	return r
}
func (a *application) catchupCheck(w interactionWork) CommandResult {
	switch {
	case !a.cfg.Catchup.Enabled:
		return catchupDenied("catchup_failed", "目前未啟用懶人包。")
	case w.channel == nil || w.i.GuildID == nil:
		return catchupDenied("catchup_channel_unsupported", "請在伺服器文字頻道使用懶人包。")
	case !w.canCatchup:
		return catchupDenied("catchup_missing_permissions", "你和 Bot 都需要檢視頻道及讀取訊息歷史的權限。")
	case w.hours < 0 || w.hours > a.cfg.Catchup.MaxHours:
		return catchupDenied("catchup_failed", "請選擇有效的小時數。")
	}
	return CommandResult{}
}
func (a *application) runCatchup(ctx context.Context, w interactionWork) (CommandResult, error) {
	code, release := a.catchups.begin(a.cfg.Catchup, w.i.ActorID, w.channel.ChannelID, time.Now())
	if code != "" {
		text := "正在整理中，請稍候。"
		if code == "catchup_cooldown" {
			text = "剛整理過，請稍後再試。"
		}
		return catchupDenied(code, text), nil
	}
	defer release()
	failed := func(err error) (CommandResult, error) {
		var j *journalError
		if errors.As(err, &j) || ctx.Err() != nil {
			return CommandResult{}, err
		}
		r := catchupResult("catchup_failed", "暫時無法整理懶人包，請稍後再試。")
		r.Outcome = "failed"
		return r, nil
	}
	o, err := a.commandChannel(ctx, w.channel, false)
	if err != nil {
		return failed(err)
	}
	record := func(e Audit) error {
		return a.journal.commit(ctx, Entry{Kind: "command_audit", InteractionID: w.i.ID, Event: &e})
	}
	s := catchupService{cfg: a.cfg.Catchup, pages: a.gateway, store: a.store,
		self: a.client.ApplicationID.String(), peers: a.cfg.Peers.IDs, conversation: a.conversation,
		current: func(scope Scope) error {
			o, err := a.commandChannel(ctx, w.channel, false)
			if err != nil {
				return err
			}
			now, err := a.store.memoryScope(ctx, *o)
			if err != nil {
				return err
			}
			if now.Epoch != scope.Epoch || now.Adult != scope.Adult || val(now.HistoryAfter) != val(scope.HistoryAfter) {
				return errScopeChanged
			}
			return nil
		}}
	r, err := s.run(ctx, w.i, *o, w.hours, record)
	if err != nil {
		return failed(err)
	}
	return r, nil
}

type catchupScan struct {
	Start, End time.Time
	Anchor     *discord.Message
	Raw        []discord.Message
	Fetched    []discord.Message
	Partial    bool
}

func messageTime(m discord.Message) time.Time {
	if !m.CreatedAt.IsZero() {
		return m.CreatedAt
	}
	return m.ID.Time()
}
func catchupFloor(now time.Time, c catchupConfig, hours int, historyAfter *string) time.Time {
	if hours == 0 {
		hours = c.MaxHours
	}
	floor := now.Add(-time.Duration(hours) * time.Hour)
	if historyAfter != nil {
		if t, err := parseTime(*historyAfter); err == nil && t.After(floor) {
			floor = t
		}
	}
	return floor
}
func scanCatchup(ctx context.Context, pages historyPager, c catchupConfig, i Invocation, hours int, historyAfter *string) (catchupScan, error) {
	end, err := parseTime(i.At)
	if err != nil {
		return catchupScan{}, err
	}
	r := catchupScan{Start: catchupFloor(end, c, hours, historyAfter), End: end}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	cursor := i.ID
	seen := map[string]bool{}
	var historyFloor time.Time
	if historyAfter != nil {
		historyFloor, err = parseTime(*historyAfter)
		if err != nil {
			return r, err
		}
	}
	for page := 0; page < c.PageCap; page++ {
		var msgs []discord.Message
		var err error
		for retry := 0; retry <= 2; retry++ {
			msgs, err = pages.historyPage(ctx, val(i.ChannelID), cursor, 100)
			if err == nil {
				break
			}
			wait, limited := rateLimitDelay(err)
			if !limited || retry == 2 || wait > 5*time.Second {
				break
			}
			select {
			case <-ctx.Done():
				err = ctx.Err()
			case <-time.After(wait):
				continue
			}
			break
		}
		if err != nil {
			// A failed/deadline-limited scan can still yield a useful partial recap.
			r.Partial = true
			return r, nil
		}
		if len(msgs) == 0 {
			return r, nil
		}
		slices.SortFunc(msgs, func(a, b discord.Message) int {
			if a.ID == b.ID {
				return 0
			}
			if a.ID > b.ID {
				return -1
			}
			return 1
		})
		// Backfill the entire fetched page, including the anchor and any older
		// entries on that page, but never cross the channel's history boundary.
		pageMessages := []discord.Message{}
		for _, m := range msgs {
			id, at := m.ID.String(), messageTime(m)
			if seen[id] || !beforeID(id, i.ID) || at.After(end) || at.Before(historyFloor) {
				continue
			}
			seen[id] = true
			r.Fetched = append(r.Fetched, m)
			pageMessages = append(pageMessages, m)
		}
		for _, m := range pageMessages {
			at := messageTime(m)
			if at.Before(r.Start) {
				return r, nil
			}
			r.Raw = append(r.Raw, m)
			if hours == 0 && m.Author.ID.String() == i.ActorID && regular(m) {
				r.Anchor, r.Start = &m, at
				return r, nil
			}
		}
		if len(msgs) < 100 || messageTime(msgs[len(msgs)-1]).Before(r.Start) {
			return r, nil
		}
		next := msgs[len(msgs)-1].ID.String()
		if !beforeID(next, cursor) {
			r.Partial = true
			return r, nil
		}
		cursor = next
	}
	r.Partial = true
	return r, nil
}

type catchupService struct {
	cfg          catchupConfig
	pages        historyPager
	store        catchupStore
	self         string
	peers        map[string]bool
	conversation *conversation
	current      func(Scope) error
}

func (s *catchupService) run(ctx context.Context, i Invocation, o Observation, hours int, audit Record) (CommandResult, error) {
	// Always wrap, including filters and provider failures that may echo the input.
	audit = redactCatchup(audit)
	scope, err := s.store.memoryScope(ctx, o)
	if err != nil {
		return CommandResult{}, err
	}
	guard := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if s.current != nil {
			return s.current(scope)
		}
		return nil
	}
	scan, err := scanCatchup(ctx, s.pages, s.cfg, i, hours, scope.HistoryAfter)
	if err != nil {
		return CommandResult{}, err
	}
	if err := guard(); err != nil {
		return CommandResult{}, err
	}
	if s.cfg.PersistFetched {
		backfill := []Message{}
		for _, m := range scan.Fetched {
			if !historyEligible(m, s.self, s.peers) {
				continue
			}
			role := "user"
			if m.Author.ID.String() == s.self {
				role = "assistant"
			}
			backfill = append(backfill, snapshot(m, role))
		}
		if err := s.store.saveContext(ctx, Turn{Scope: scope}, backfill); err != nil {
			return CommandResult{}, err
		}
	}
	data := prepareCatchup(scan, s.cfg, s.self, s.peers)
	transcript := data.Lines
	chunks := [][]catchupLine{transcript}
	multi := utf16Len(compactJSON(transcript)) > s.cfg.SinglePassChars
	if multi {
		chunks = chunkCatchup(transcript, 16000)
		if len(chunks) > s.cfg.MaxChunks {
			for _, chunk := range chunks[:len(chunks)-s.cfg.MaxChunks] {
				data.Skipped += len(chunk)
			}
			chunks = chunks[len(chunks)-s.cfg.MaxChunks:]
		}
	}
	// Filters see precisely the transcript supplied to the summarizer (or list).
	selected := []catchupLine{}
	for _, chunk := range chunks {
		selected = append(selected, chunk...)
	}
	data.Covered = len(selected)
	c := s.conversation
	if scope.Adult && len(selected) > 0 {
		allowed, err := c.allow(ctx, "input", selected, audit, guard)
		if err != nil {
			return CommandResult{}, err
		}
		if !allowed {
			return catchupDenied("catchup_failed", c.p.Refusal), nil
		}
	}
	var summary catchupSummary
	code := "catchup_summarized"
	if len(data.Messages) < s.cfg.MinMessages {
		code = "catchup_listed"
		if len(data.Messages) == 0 {
			code = "catchup_empty"
		}
	} else {
		tone := c.p.General
		if scope.Adult {
			tone = c.p.Adult
		}
		var sample strings.Builder
		for _, line := range selected {
			sample.WriteString(line.Text)
			sample.WriteByte('\n')
		}
		system := catchupSystem(tone, sample.String(), len(data.Lines))
		ask := func(stage string, input any) (Fields, error) {
			return c.model.ask(ctx, stage, prompt(system, input), validateCatchup(len(data.Lines)), audit, guard)
		}
		var obj Fields
		if !multi {
			obj, err = ask("catchup", chunks[0])
		} else {
			partials := []Fields{}
			for _, chunk := range chunks {
				part, e := ask("catchup_map", chunk)
				if e != nil {
					return CommandResult{}, e
				}
				partials = append(partials, part)
			}
			obj, err = ask("catchup_reduce", Fields{"instruction": "依原始全域索引合併以下局部摘要，去除重複，不加入新事實。", "summaries": partials})
		}
		if err != nil {
			return CommandResult{}, err
		}
		if err := decode([]byte(compactJSON(obj)), &summary, true); err != nil {
			return CommandResult{}, err
		}
	}
	text := renderCatchup(s.cfg, i, scan, data, summary, hours, code != "catchup_summarized")
	if scope.Adult && len(selected) > 0 {
		allowed, err := c.allow(ctx, "output", text, audit, guard)
		if err != nil {
			return CommandResult{}, err
		}
		if !allowed {
			return catchupDenied("catchup_failed", c.p.Refusal), nil
		}
	}
	if err := guard(); err != nil {
		return CommandResult{}, err
	}
	return catchupResult(code, text), nil
}

func catchupLink(i Invocation, id string) string {
	return fmt.Sprintf("https://discord.com/channels/%s/%s/%s", val(i.GuildID), val(i.ChannelID), id)
}
