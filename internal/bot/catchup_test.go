package bot

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/rest"
	"github.com/disgoorg/snowflake/v2"
	"github.com/google/uuid"
)

var catchupNow = time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)

func catchupInvocation() Invocation {
	return Invocation{ID: snowflake.New(catchupNow).String(), GuildID: ptr(guildID), ChannelID: ptr(roomID), ActorID: userID, Name: "catchup", At: iso(catchupNow)}
}
func catchupMessage(at time.Time, author string) discord.Message {
	return discord.Message{ID: snowflake.New(at), ChannelID: sid(roomID), CreatedAt: at,
		Author: discord.User{ID: sid(author), Username: "名字" + author}, Content: "聊天內容"}
}
func catchupMessages(n int, text string) []discord.Message {
	out := []discord.Message{}
	for j := 0; j < n; j++ {
		m := catchupMessage(catchupNow.Add(-time.Duration(j+1)*time.Minute), "20")
		m.Content = text
		out = append(out, m)
	}
	return out
}

type catchupPages struct {
	pages    [][]discord.Message
	errs     []error
	cursors  []string
	deadline bool
}

func (p *catchupPages) historyPage(ctx context.Context, channel, before string, limit int) ([]discord.Message, error) {
	p.cursors = append(p.cursors, before)
	if at, ok := ctx.Deadline(); ok && time.Until(at) <= 45*time.Second {
		p.deadline = true
	}
	if channel != roomID || limit != 100 {
		return nil, errors.New("wrong page arguments")
	}
	if len(p.errs) > 0 {
		err := p.errs[0]
		p.errs = p.errs[1:]
		if err != nil {
			return nil, err
		}
	}
	if len(p.pages) == 0 {
		return nil, nil
	}
	page := p.pages[0]
	p.pages = p.pages[1:]
	return slices.Clone(page), ctx.Err()
}
func TestCatchupWindow(t *testing.T) {
	c, i := defaultCatchup(), catchupInvocation()
	for _, tc := range []struct {
		name       string
		hours      int
		floor      *string
		anchorAge  time.Duration
		wantAge    time.Duration
		wantAnchor bool
		wantRaw    int
	}{
		{"anchor", 0, nil, 2 * time.Hour, 2 * time.Hour, true, 2},
		{"never", 0, nil, 0, 12 * time.Hour, false, 2},
		{"old anchor", 0, nil, 13 * time.Hour, 12 * time.Hour, false, 1},
		{"hours ignores anchor", 4, nil, 2 * time.Hour, 4 * time.Hour, false, 2},
		{"history floor", 0, ptr(iso(catchupNow.Add(-90 * time.Minute))), 2 * time.Hour, 90 * time.Minute, false, 1},
		{"hours history floor", 4, ptr(iso(catchupNow.Add(-30 * time.Minute))), 2 * time.Hour, 30 * time.Minute, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			msgs := []discord.Message{catchupMessage(catchupNow.Add(-time.Hour), "20")}
			if tc.anchorAge > 0 {
				msgs = append(msgs, catchupMessage(catchupNow.Add(-tc.anchorAge), userID))
			} else {
				msgs = append(msgs, catchupMessage(catchupNow.Add(-2*time.Hour), "20"))
			}
			p := &catchupPages{pages: [][]discord.Message{msgs}}
			r, err := scanCatchup(t.Context(), p, c, i, tc.hours, tc.floor)
			require(t, err)
			if !r.Start.Equal(catchupNow.Add(-tc.wantAge)) || (r.Anchor != nil) != tc.wantAnchor || len(r.Raw) != tc.wantRaw || r.Partial || !p.deadline {
				t.Fatalf("%+v raw=%d", r, len(r.Raw))
			}
			if p.cursors[0] != i.ID {
				t.Fatal(p.cursors)
			}
		})
	}
}
func TestCatchupPaging(t *testing.T) {
	c, i := defaultCatchup(), catchupInvocation()
	msgs := catchupMessages(200, "話題")
	for _, tc := range []struct {
		name    string
		pages   [][]discord.Message
		cap     int
		calls   int
		partial bool
		n       int
	}{
		{"empty", nil, 10, 1, false, 0},
		{"short", [][]discord.Message{msgs[:2]}, 10, 1, false, 2},
		{"cursor and empty", [][]discord.Message{msgs[:100], msgs[100:], nil}, 10, 3, false, 200},
		{"cap", [][]discord.Message{msgs[:100], msgs[100:]}, 1, 1, true, 100},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c.PageCap = tc.cap
			p := &catchupPages{pages: tc.pages}
			r, err := scanCatchup(t.Context(), p, c, i, 0, nil)
			require(t, err)
			if r.Partial != tc.partial || len(p.cursors) != tc.calls || len(r.Raw) != tc.n {
				t.Fatalf("%+v calls=%v", r, p.cursors)
			}
			if tc.calls > 1 && p.cursors[1] != msgs[99].ID.String() {
				t.Fatal(p.cursors)
			}
		})
	}
	// An old message stops a full page, even when the remaining entries are bots.
	old := slices.Clone(msgs[:100])
	old[99] = catchupMessage(catchupNow.Add(-13*time.Hour), "20")
	p := &catchupPages{pages: [][]discord.Message{old, msgs[100:]}}
	r, err := scanCatchup(t.Context(), p, defaultCatchup(), i, 0, nil)
	require(t, err)
	if len(r.Raw) != 99 || len(p.cursors) != 1 || r.Partial {
		t.Fatal(r)
	}
	// Webhook/system messages by the actor must not become anchors.
	msgs = catchupMessages(3, "內容")
	msgs[0].Author.ID, msgs[0].WebhookID = sid(userID), ptr(sid("99"))
	msgs[1].Author.ID, msgs[1].Type = sid(userID), discord.MessageTypeChannelNameChange
	p = &catchupPages{pages: [][]discord.Message{msgs}}
	r, err = scanCatchup(t.Context(), p, defaultCatchup(), i, 0, nil)
	require(t, err)
	if r.Anchor != nil {
		t.Fatal("invalid anchor")
	}
}
func TestCatchupRateLimit(t *testing.T) {
	limited := func(delay string) error {
		return &rest.Error{Response: &http.Response{StatusCode: 429, Header: http.Header{"Retry-After": []string{delay}}}}
	}
	for _, tc := range []struct {
		name    string
		errs    []error
		calls   int
		partial bool
	}{
		{"retry", []error{limited("0"), limited("0"), nil}, 3, false},
		{"exhausted", []error{limited("0"), limited("0"), limited("0")}, 3, true},
		{"long wait", []error{limited("6")}, 1, true},
		{"other error", []error{errors.New("offline")}, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &catchupPages{pages: [][]discord.Message{catchupMessages(1, "資料")}, errs: tc.errs}
			r, err := scanCatchup(t.Context(), p, defaultCatchup(), catchupInvocation(), 0, nil)
			require(t, err)
			if r.Partial != tc.partial || len(p.cursors) != tc.calls {
				t.Fatal(r, p.cursors)
			}
			for _, cursor := range p.cursors {
				if cursor != catchupInvocation().ID {
					t.Fatal("retry advanced cursor")
				}
			}
		})
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	p := &catchupPages{errs: []error{limited("0")}}
	started := time.Now()
	r, err := scanCatchup(ctx, p, defaultCatchup(), catchupInvocation(), 0, nil)
	require(t, err)
	if !r.Partial || time.Since(started) > time.Second {
		t.Fatal("not context aware")
	}
}
func TestCatchupFilteringAndTranscript(t *testing.T) {
	msgs := catchupMessages(11, "正常")
	msgs[0].Author.Bot, msgs[0].Author.ID = true, sid("99")
	msgs[1].WebhookID = ptr(sid("99"))
	msgs[2].Content = thinkingText
	msgs[3].Type = discord.MessageTypeChannelNameChange
	msgs[4].Author.Bot, msgs[4].Author.ID, msgs[4].Author.Username = true, sid("30"), "名字30"
	msgs[5].Author.Bot, msgs[5].Author.ID, msgs[5].Author.Username = true, sid("40"), "名字40"
	msgs[6].Content = strings.Repeat("} ```\n", 5)
	msgs[7].Content, msgs[7].Attachments = "", []discord.Attachment{{ContentType: ptr("image/png")}}
	msgs[8].Content, msgs[8].Attachments = "", []discord.Attachment{{Filename: "a.txt"}}
	msgs[9].Content = "你好 <@20> <@!30> <@888> <:happy:123> <a:dance:456>" + strings.Repeat("魚", 500)
	msgs[9].MessageReference = &discord.MessageReference{MessageID: &msgs[10].ID}
	msgs[9].Member = &discord.Member{Nick: ptr("暱稱")}
	msgs[10].Author.Username = "人類"
	scan := catchupScan{Raw: msgs}
	c := defaultCatchup()
	data := prepareCatchup(scan, c, "30", map[string]bool{"40": true})
	if len(data.Messages) != 6 || data.Bots != 1 {
		t.Fatalf("%+v", data)
	}
	if !data.Lines[4].Bot || !data.Lines[5].Bot {
		t.Fatal("own and peer must be flagged")
	}
	if data.Lines[1].Reply != 1 || data.Lines[1].Name != "暱稱" || utf16Len(data.Lines[1].Text) != 400 ||
		!strings.Contains(data.Lines[1].Text, "@人類 @名字30 @某人 :happy: :dance:") {
		t.Fatal(data.Lines)
	}
	if data.Lines[2].Text != "[附件]" || data.Lines[3].Text != "[圖片]" {
		t.Fatal(data.Lines)
	}
	if data.Lines[0].Time != "19:49" {
		t.Fatal(data.Lines[0])
	}
	c.IncludePeerBots = false
	if len(prepareCatchup(scan, c, "30", map[string]bool{"40": true}).Messages) != 5 {
		t.Fatal("peer not excluded")
	}
	c.MaxMessages = 2
	data = prepareCatchup(scan, c, "30", map[string]bool{"40": true})
	if data.Skipped != 3 || len(data.Messages) != 2 {
		t.Fatal(data)
	}
}

type catchupMemory struct {
	scope Scope
	turn  Turn
	saved []Message
	calls int
}

func (s *catchupMemory) memoryScope(_ context.Context, o Observation) (Scope, error) {
	s.scope.Observation = o
	return s.scope, nil
}
func (s *catchupMemory) saveContext(_ context.Context, t Turn, ms []Message) error {
	s.turn, s.saved = t, slices.Clone(ms)
	s.calls++
	return nil
}

type catchupModel struct {
	t       *testing.T
	stages  []string
	prompts []Prompt
	reject  string
}

func (m *catchupModel) ask(_ context.Context, stage string, p Prompt, valid func(Fields) bool, record Record, _ func() error) (Fields, error) {
	m.stages = append(m.stages, stage)
	m.prompts = append(m.prompts, p)
	require(m.t, record(Audit{Stage: stage, Outcome: "started", Data: Fields{"model": "fake", "messages": p}}))
	var out Fields
	if strings.HasPrefix(stage, "filter_") {
		out = Fields{"verdict": "allow"}
		if m.reject == stage {
			out = Fields{"verdict": "reject", "reason": "PRIVATE_CHANNEL_TEXT"}
		}
	} else {
		require(m.t, decode([]byte(`{"overview":"總覽","topics":[{"title":"話題","people":["甲"],"points":["甲提出計畫"],"refs":[1]}],"open":[]}`), &out, false))
	}
	if !valid(out) {
		m.t.Fatal("fake summary invalid", out)
	}
	require(m.t, record(Audit{Stage: stage, Outcome: "received", Data: Fields{"model": "fake", "choices": []any{"PRIVATE_CHANNEL_TEXT"}, "usage": Fields{"prompt_tokens": 10, "completion_tokens": 5}}}))
	return out, nil
}
func TestCatchupService(t *testing.T) {
	for _, tc := range []struct {
		name     string
		n        int
		adult    bool
		reject   string
		wantCode string
		stages   []string
	}{
		{"empty", 0, false, "", "catchup_empty", nil},
		{"list", 4, false, "", "catchup_listed", nil},
		{"single", 6, false, "", "catchup_summarized", []string{"catchup"}},
		{"adult", 6, true, "", "catchup_summarized", []string{"filter_input", "catchup", "filter_output"}},
		{"adult reject input", 6, true, "filter_input", "catchup_failed", []string{"filter_input"}},
		{"adult reject output", 6, true, "filter_output", "catchup_failed", []string{"filter_input", "catchup", "filter_output"}},
		{"adult list reviewed", 2, true, "", "catchup_listed", []string{"filter_input", "filter_output"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			model := &catchupModel{t: t, reject: tc.reject}
			store := &catchupMemory{scope: Scope{Epoch: 3}}
			s := catchupService{cfg: defaultCatchup(), pages: &catchupPages{pages: [][]discord.Message{catchupMessages(tc.n, "PRIVATE_CHANNEL_TEXT 唔係")}}, store: store, self: "30",
				conversation: &conversation{model: model, p: prompts{General: "GENERAL_TONE", Adult: "ADULT_TONE", Filter: "FILTER", Refusal: "固定拒絕"}}}
			events := []Audit{}
			r, err := s.run(t.Context(), catchupInvocation(), Observation{GuildID: guildID, ChannelID: roomID, Adult: tc.adult}, 0, func(a Audit) error { events = append(events, a); return nil })
			require(t, err)
			if r.Code != tc.wantCode || !reflect.DeepEqual(model.stages, tc.stages) {
				t.Fatal(r, model.stages)
			}
			if r.Reply != nil || strings.Contains(compactJSON(r), "總覽") || strings.Contains(compactJSON(r), "PRIVATE_CHANNEL_TEXT") {
				t.Fatal("summary journaled")
			}
			if strings.Contains(compactJSON(events), "PRIVATE_CHANNEL_TEXT") {
				t.Fatal("audit leaked text", events)
			}
			if tc.reject != "" && r.Public != "固定拒絕" {
				t.Fatal(r)
			}
			for j, stage := range model.stages {
				if !strings.HasPrefix(stage, "catchup") {
					continue
				}
				wantTone, wrongTone := "GENERAL_TONE", "ADULT_TONE"
				if tc.adult {
					wantTone, wrongTone = wrongTone, wantTone
				}
				if !strings.Contains(model.prompts[j][0].Content, wantTone) || strings.Contains(model.prompts[j][0].Content, wrongTone) ||
					!strings.Contains(model.prompts[j][0].Content, "香港粵語") || !strings.Contains(model.prompts[j][0].Content, trustBoundary) {
					t.Fatal(model.prompts[j])
				}
			}
			if store.calls != 1 || len(store.saved) != tc.n || store.turn.Scope.Epoch != 3 {
				t.Fatal(store)
			}
		})
	}
}
func TestCatchupBackfill(t *testing.T) {
	msgs := catchupMessages(7, "內容")
	msgs[0].Author.Bot, msgs[0].Author.ID = true, sid("99")
	msgs[1].WebhookID = ptr(sid("9"))
	msgs[2].Content = thinkingText
	msgs[3].Author.Bot, msgs[3].Author.ID = true, sid("30")
	msgs[4].Author.Bot, msgs[4].Author.ID = true, sid("40")
	store := &catchupMemory{scope: Scope{Epoch: 9, HistoryAfter: ptr(iso(catchupNow.Add(-6 * time.Minute)))}}
	cfg := defaultCatchup()
	cfg.IncludePeerBots = false // persistence follows history(), not the summary's peer toggle
	s := catchupService{cfg: cfg, pages: &catchupPages{pages: [][]discord.Message{msgs}}, store: store, self: "30", peers: map[string]bool{"40": true}}
	r, err := s.run(t.Context(), catchupInvocation(), Observation{GuildID: guildID, ChannelID: roomID}, 0, func(Audit) error { return nil })
	require(t, err)
	if r.Code != "catchup_listed" || len(store.saved) != 3 || store.saved[0].Role != "assistant" || store.saved[1].Role != "user" || store.turn.Scope.Epoch != 9 {
		t.Fatal(r, store)
	}
	for _, m := range store.saved {
		if m.CreatedAt < *store.scope.HistoryAfter {
			t.Fatal("history floor ignored")
		}
	}
	s.cfg.PersistFetched = false
	s.pages = &catchupPages{}
	_, err = s.run(t.Context(), catchupInvocation(), Observation{}, 0, func(Audit) error { return nil })
	require(t, err)
	if store.calls != 1 {
		t.Fatal("persistFetched ignored")
	}
}
func TestCatchupMapReduce(t *testing.T) {
	for _, count := range []int{12, 300} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			cfg := defaultCatchup()
			cfg.SinglePassChars, cfg.MaxChunks = 4000, 2
			model := &catchupModel{t: t}
			s := catchupService{cfg: cfg, pages: &catchupPages{pages: [][]discord.Message{}}, store: &catchupMemory{}, self: "30", conversation: &conversation{model: model}}
			msgs := catchupMessages(count, strings.Repeat("魚", 400))
			pages := &catchupPages{}
			for j := 0; j < len(msgs); j += 100 {
				pages.pages = append(pages.pages, msgs[j:min(j+100, len(msgs))])
			}
			s.pages = pages
			r, err := s.run(t.Context(), catchupInvocation(), Observation{ChannelID: roomID, GuildID: guildID}, 0, func(Audit) error { return nil })
			require(t, err)
			if r.Code != "catchup_summarized" || model.stages[len(model.stages)-1] != "catchup_reduce" {
				t.Fatal(r, model.stages)
			}
			if len(model.stages) > cfg.MaxChunks+1 {
				t.Fatal(model.stages)
			}
			for j, stage := range model.stages[:len(model.stages)-1] {
				if stage != "catchup_map" || utf16Len(model.prompts[j][1].Content) > 16000 {
					t.Fatal(stage)
				}
			}
			if count == 300 {
				var first []catchupLine
				require(t, decode([]byte(model.prompts[0][1].Content), &first, true))
				if first[0].Index <= 1 || !strings.Contains(r.Public, "略過較舊") {
					t.Fatal(first[0], r)
				}
			}
		})
	}
}
func TestValidateCatchup(t *testing.T) {
	good := `{"overview":"總覽","topics":[{"title":"話題","people":["甲"],"points":["重點"],"refs":[1,5]}],"open":[{"text":"問題","refs":[2]}]}`
	for _, tc := range []struct {
		json  string
		valid bool
	}{
		{good, true}, {`{"overview":"","topics":[],"open":[]}`, true},
		{strings.Replace(good, `"總覽"`, `"`+strings.Repeat("魚", 301)+`"`, 1), false},
		{strings.Replace(good, `"話題"`, `"`+strings.Repeat("魚", 41)+`"`, 1), false},
		{strings.Replace(good, `"重點"`, `"`+strings.Repeat("魚", 121)+`"`, 1), false},
		{strings.Replace(good, `[1,5]`, `[0]`, 1), false}, {strings.Replace(good, `[1,5]`, `[6]`, 1), false},
		{strings.Replace(good, `[1,5]`, `[1.5]`, 1), false}, {strings.Replace(good, `[1,5]`, `["1"]`, 1), false},
		{strings.Replace(good, `[1,5]`, `[1,2,3,4]`, 1), false},
		{strings.Replace(good, `"points":`, `"extra":0,"points":`, 1), false},
		{strings.Replace(good, `"overview":`, `"extra":0,"overview":`, 1), false},
		{`{"overview":"","topics":null,"open":[]}`, false}, {`{"overview":"","topics":[]}`, false},
	} {
		var obj Fields
		require(t, decode([]byte(tc.json), &obj, false))
		if got := validateCatchup(5)(obj); got != tc.valid {
			t.Fatalf("valid=%v want=%v: %s", got, tc.valid, tc.json)
		}
	}
	for _, key := range []string{"topics", "open"} {
		obj := Fields{"overview": "", "topics": []any{}, "open": []any{}}
		items := []any{}
		for j := 0; j < 9; j++ {
			if key == "topics" {
				items = append(items, Fields{"title": "", "people": []any{}, "points": []any{}, "refs": []any{}})
			} else {
				items = append(items, Fields{"text": "", "refs": []any{}})
			}
		}
		obj[key] = items
		if validateCatchup(5)(obj) {
			t.Fatal("too many", key)
		}
	}
}
func TestCatchupRender(t *testing.T) {
	i, c := catchupInvocation(), defaultCatchup()
	msgs := catchupMessages(6, "內容")
	msgs[1].Content = "<@" + userID + "> 喂"
	msgs[2].MessageReference = &discord.MessageReference{MessageID: &msgs[5].ID}
	msgs[2].ReferencedMessage = ptr(catchupMessage(catchupNow.Add(-time.Hour), userID))
	msgs[5].Author.ID = sid(userID)
	scan := catchupScan{Start: catchupNow.Add(-time.Hour), End: catchupNow, Raw: msgs, Anchor: &msgs[5], Partial: true}
	data := prepareCatchup(scan, c, "30", nil)
	summary := catchupSummary{Overview: "<think>PRIVATE</think>總覽 @everyone @here https://evil.test/path", Topics: []catchupTopic{{Title: "第一", People: []string{"甲"}, Points: []string{"重要"}, Refs: []int{1}}, {Title: "第二", Points: []string{strings.Repeat("魚", 120)}, Refs: []int{2}}}, Open: []catchupOpen{{Text: "最後刪除", Refs: []int{3}}}}
	text := renderCatchup(c, i, scan, data, summary, 0, false)
	for _, want := range []string{"📌 懶人包", "你上次發言：[連結](<https://discord.com/channels/", "▍與你有關：", "提到你", "回覆了你", "@\u200beveryone", "部分結果", "[#1](<" + catchupLink(i, data.Messages[0].ID) + ">)"} {
		if !strings.Contains(text, want) {
			t.Fatalf("missing %q in %s", want, text)
		}
	}
	if strings.Contains(text, "PRIVATE") || strings.Contains(text, "evil.test") || strings.Contains(text, "@everyone") {
		t.Fatal(text)
	}
	// Under pressure open items go first, then later topics, never header/related.
	c.MaxReplyChars = utf16Len(text) - 5
	trimmed := renderCatchup(c, i, scan, data, summary, 0, false)
	if strings.Contains(trimmed, "最後刪除") || !strings.Contains(trimmed, "第二") || !strings.Contains(trimmed, "第一") {
		t.Fatal(trimmed)
	}
	for _, limit := range []int{500, 650, 900, 1900} {
		c.MaxReplyChars = limit
		text = renderCatchup(c, i, scan, data, summary, 0, false)
		if utf16Len(text) > limit || !strings.Contains(text, "▍與你有關：") || !strings.HasPrefix(text, "📌 懶人包") {
			t.Fatal(limit, text)
		}
	}
	for _, raw := range []string{"[link](https://evil.test)", "[link](<https://evil.test>)", "www.evil.test", "https://evil.test", "<analysis>hidden</analysis>ok"} {
		clean := catchupSanitize(raw)
		if strings.Contains(clean, "evil.test") || strings.Contains(clean, "hidden") {
			t.Fatal(raw, clean)
		}
	}
}
func TestCatchupGuardsAndPermissions(t *testing.T) {
	c := defaultCatchup()
	g := catchupGuards{}
	code, done := g.begin(c, "u1", "ch1", catchupNow)
	if code != "" {
		t.Fatal(code)
	}
	if code, _ := g.begin(c, "u2", "ch1", catchupNow); code != "catchup_busy" {
		t.Fatal(code)
	}
	_, done2 := g.begin(c, "u2", "ch2", catchupNow)
	if code, _ := g.begin(c, "u3", "ch3", catchupNow); code != "catchup_busy" {
		t.Fatal(code)
	}
	done()
	done()
	done2()
	if code, _ := g.begin(c, "u1", "ch3", catchupNow.Add(time.Second)); code != "catchup_cooldown" {
		t.Fatal(code)
	}
	if code, done := g.begin(c, "u1", "ch1", catchupNow.Add(121*time.Second)); code != "" {
		t.Fatal(code)
	} else {
		done()
	}
	c.MaxRunsPerChannelPerHour = 2
	if code, _ := g.begin(c, "u4", "ch1", catchupNow.Add(122*time.Second)); code != "catchup_busy" {
		t.Fatal(code)
	}
	if code, done := g.begin(c, "u4", "ch1", catchupNow.Add(2*time.Hour)); code != "" {
		t.Fatal(code)
	} else {
		done()
	}
	permissions := discord.PermissionViewChannel | discord.PermissionReadMessageHistory
	if !catchupPermissions(permissions, permissions) || catchupPermissions(0, permissions) || catchupPermissions(permissions, discord.PermissionViewChannel) {
		t.Fatal("permissions")
	}
	a := application{cfg: config{Catchup: c}}
	w := interactionWork{i: catchupInvocation()}
	if r := a.catchupCheck(w); r.Code != "catchup_channel_unsupported" || r.Reply != nil {
		t.Fatal(r)
	}
	w.channel = &Observation{ChannelID: roomID}
	if r := a.catchupCheck(w); r.Code != "catchup_missing_permissions" {
		t.Fatal(r)
	}
	w.canCatchup = true
	if r := a.catchupCheck(w); r.Code != "" {
		t.Fatal(r)
	}
}
func TestCatchupConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	env := func(key string) string {
		if key == "BOT_CONFIG_PATH" {
			return path
		}
		return ""
	}
	load := func(raw string) (fileConfig, error) {
		require(t, os.WriteFile(path, []byte(raw), 0600))
		return readFileConfig(env)
	}
	f, err := load(`{}`)
	require(t, err)
	if !reflect.DeepEqual(f.Catchup, defaultCatchup()) {
		t.Fatal(f.Catchup)
	}
	f, err = load(`{"catchup":{"enabled":false,"cooldownSeconds":0,"persistFetched":false}}`)
	require(t, err)
	if f.Catchup.Enabled || f.Catchup.CooldownSeconds != 0 || f.Catchup.PersistFetched || f.Catchup.MaxHours != 12 {
		t.Fatal(f.Catchup)
	}
	if len(catalog(false, f.Catchup)) != 6 {
		t.Fatal("disabled command registered")
	}
	for key, bounds := range map[string][2]int{"maxHours": {1, 24}, "minMessages": {1, 50}, "maxMessages": {50, 2000}, "pageCap": {1, 30}, "singlePassChars": {4000, 60000}, "maxChunks": {1, 8}, "maxReplyChars": {500, 1990}, "cooldownSeconds": {0, 3600}, "maxConcurrent": {1, 8}, "maxRunsPerChannelPerHour": {1, 120}} {
		for _, n := range []int{bounds[0] - 1, bounds[1] + 1} {
			if _, err := load(compactJSON(Fields{"catchup": Fields{key: n}})); err == nil {
				t.Fatal(key, n)
			}
		}
		for _, n := range bounds {
			if _, err := load(compactJSON(Fields{"catchup": Fields{key: n}})); err != nil {
				t.Fatal(key, n, err)
			}
		}
	}
	for _, raw := range []string{`{"catchup":{"public":true}}`, `{"catchup":{"timezone":"Not/AZone"}}`, `{"catchup":{"timezone":""}}`, `{"catchup":{"maxHours":"12"}}`, `{"catchup":{"enabled":1}}`} {
		if _, err := load(raw); err == nil {
			t.Fatal(raw)
		}
	}
}

type catchupTransport func(*http.Request) (*http.Response, error)

func (f catchupTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestCatchupAuditAndModelBudgets(t *testing.T) {
	c := modelFor("https://local.invalid/v1", "", "fake", "", "")
	c.Tokens, c.ControlTokens, c.ReviewTokens = 3000, 1000, 2000
	c.Effort, c.ControlEffort, c.ReviewEffort = "high", "none", "low"
	c.Timeout = 90 * time.Second
	events := []Audit{}
	record := redactCatchup(func(a Audit) error { events = append(events, a); return nil })
	client := &http.Client{Transport: catchupTransport(func(r *http.Request) (*http.Response, error) {
		raw, err := io.ReadAll(r.Body)
		require(t, err)
		var payload Fields
		require(t, decode(raw, &payload, false))
		if payload["max_tokens"] != json.Number("3000") || payload["reasoning_effort"] != "high" {
			t.Fatal(payload)
		}
		deadline, ok := r.Context().Deadline()
		if !ok || time.Until(deadline) < 85*time.Second {
			t.Fatal("catchup timeout capped")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"model":"response-model","usage":{"prompt_tokens":10,"prompt_tokens_details":{"cached_tokens":2},"completion_tokens":5},"choices":[{"message":{"content":"{\"overview\":\"PRIVATE_SUMMARY\",\"topics\":[],\"open\":[]}"},"finish_reason":"stop"}]}`)), Header: http.Header{}}, nil
	})}
	m := newModel(config{Routes: []modelConfig{c}}, client)
	for _, stage := range []string{"catchup", "catchup_map", "catchup_reduce"} {
		_, err := m.ask(t.Context(), stage, Prompt{{"system", "PRIVATE_TRANSCRIPT"}, {"user", "PRIVATE_TRANSCRIPT"}}, validateCatchup(1), record, nil)
		require(t, err)
	}
	for _, event := range events {
		raw := compactJSON(event.Data)
		if strings.Contains(raw, "PRIVATE") || strings.Contains(raw, "choices") || strings.Contains(raw, "messages") {
			t.Fatal(raw)
		}
		var fields Fields
		require(t, decode([]byte(raw), &fields, false))
		if event.Outcome == "started" && (len(fields) != 3 || fields["messageCount"] != json.Number("2")) {
			t.Fatal(fields)
		}
		if event.Outcome == "received" && (len(fields) != 2 || fields["model"] != "response-model" || fields["usage"] == nil) {
			t.Fatal(fields)
		}
	}
	for _, stage := range []string{"filter_input", "filter_output"} {
		require(t, record(Audit{Stage: stage, Outcome: "failed", Data: Fields{"body": "PRIVATE_TRANSCRIPT"}}))
		require(t, record(Audit{Stage: stage, Outcome: "reject", Data: Fields{"reason": "PRIVATE_TRANSCRIPT"}}))
	}
	if strings.Contains(compactJSON(events), "PRIVATE") {
		t.Fatal(events)
	}
	// Exercise qUsage's stage allowlist and nested usage paths against each store.
	for _, driver := range []string{"duckdb", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			s := fixtureDB(t, driver, true)
			i := catchupInvocation()
			require(t, s.apply(t.Context(), uuid.NewString(), Entry{Kind: "command_received", Invocation: &i}))
			for _, event := range events {
				require(t, s.apply(t.Context(), uuid.NewString(), Entry{Kind: "command_audit", InteractionID: i.ID, Event: &event}))
			}
			u, err := s.usage(t.Context(), c, true)
			require(t, err)
			if u.Matched != 3 || u.Uncached != 24 || u.Cached != 6 || u.Output != 15 {
				t.Fatal(u)
			}
			r := catchupResult("catchup_summarized", "PRIVATE_SUMMARY")
			entry := Entry{Kind: "command_result", InteractionID: i.ID, CompletedAt: iso(catchupNow), Result: &r}
			if strings.Contains(compactJSON(entry), "PRIVATE_SUMMARY") || strings.Contains(compactJSON(entry), `"reply"`) {
				t.Fatal(entry)
			}
			require(t, s.apply(t.Context(), uuid.NewString(), entry))
		})
	}
}
