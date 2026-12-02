package bot

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/rest"
	"github.com/disgoorg/snowflake/v2"
)

func TestCatalogContract(t *testing.T) {
	for _, global := range []bool{false, true} {
		var defs []map[string]any
		require(t, decode([]byte(compactJSON(catalog(global))), &defs, false))
		if len(defs) != 7 {
			t.Fatal(defs)
		}
		m := map[string]map[string]any{}
		for _, d := range defs {
			m[d["name"].(string)] = d
			_, ctx := d["contexts"]
			if ctx != global {
				t.Fatal(d)
			}
		}
		for _, name := range []string{"install", "uninstall"} {
			if m[name]["default_member_permissions"] != "16" {
				t.Fatal(m[name])
			}
		}
		for _, name := range []string{"usage", "remember"} {
			v, ok := m[name]["default_member_permissions"]
			if !ok || v != nil {
				t.Fatal(m[name])
			}
		}
		if global && compactJSON(m["remember"]["contexts"]) != "[0,1]" {
			t.Fatal(m["remember"])
		}
		if compactJSON(m["catchup"]["name_localizations"]) != `{"zh-TW":"懶人包"}` ||
			compactJSON(m["catchup"]["description_localizations"]) != `{"zh-TW":"整理你上次發言後頻道的懶人包（最多 12 小時）"}` {
			t.Fatal(m["catchup"])
		}
		options := m["catchup"]["options"].([]any)
		if len(options) != 1 || options[0].(map[string]any)["name"] != "hours" {
			t.Fatal(options)
		}
		if _, hasQ := m["q"]; hasQ {
			t.Fatal(defs)
		}
	}
}

type fakeCommands struct {
	rest.Applications
	app       snowflake.ID
	existing  []discord.ApplicationCommand
	deletions []snowflake.ID
	deployed  []string
}

func (f *fakeCommands) GetCurrentApplication(...rest.RequestOpt) (*discord.Application, error) {
	return &discord.Application{ID: f.app}, nil
}
func (f *fakeCommands) GetGuildCommands(a, g snowflake.ID, _ bool, _ ...rest.RequestOpt) ([]discord.ApplicationCommand, error) {
	if a != f.app || g.String() != guildID {
		return nil, errors.New("scope mismatch")
	}
	return f.existing, nil
}
func (f *fakeCommands) DeleteGuildCommand(a, g, id snowflake.ID, _ ...rest.RequestOpt) error {
	if a != f.app || g.String() != guildID {
		return errors.New("scope mismatch")
	}
	f.deletions = append(f.deletions, id)
	return nil
}
func (f *fakeCommands) CreateGuildCommand(a, g snowflake.ID, c discord.ApplicationCommandCreate, _ ...rest.RequestOpt) (discord.ApplicationCommand, error) {
	if a != f.app || g.String() != guildID {
		return nil, errors.New("scope mismatch")
	}
	f.deployed = append(f.deployed, c.CommandName())
	return nil, nil
}
func TestCommandDeleteIsScopedAndExplicit(t *testing.T) {
	ctx := context.Background()
	app, id := sid(userID), nextTestID(1)
	var decoded discord.UnmarshalApplicationCommand
	require(t, decode([]byte(compactJSON(Fields{"name": "obsolete", "id": id, "application_id": app.String(), "guild_id": guildID, "type": 1, "version": id})), &decoded, false))
	f := &fakeCommands{app: app, existing: []discord.ApplicationCommand{decoded.ApplicationCommand}}
	menu := catalog(false)
	target := cliScope{guildID: guildID}
	var out bytes.Buffer
	require(t, operateCommands(ctx, f, Credentials{ApplicationID: app.String()}, target, "deploy", "", false, menu, &out))
	if len(f.deployed) != 7 || len(f.deletions) != 0 {
		t.Fatal(f.deployed, f.deletions)
	}
	require(t, operateCommands(ctx, f, Credentials{}, target, "delete", id, false, menu, &out))
	if len(f.deletions) != 0 || !strings.Contains(out.String(), "Preview") {
		t.Fatal(out.String())
	}
	if err := operateCommands(ctx, f, Credentials{ApplicationID: roomID}, target, "delete", id, true, menu, &out); err == nil {
		t.Fatal("wrong app accepted")
	}
	if err := operateCommands(ctx, f, Credentials{}, target, "delete", roomID, true, menu, &out); err == nil {
		t.Fatal("nonexistent ID accepted")
	}
	require(t, operateCommands(ctx, f, Credentials{}, target, "delete", id, true, menu, &out))
	if !reflect.DeepEqual(f.deletions, []snowflake.ID{sid(id)}) {
		t.Fatal(f.deletions)
	}
}

func TestStrictModerationAndRetryFallback(t *testing.T) {
	events := []Audit{}
	record := func(a Audit) error { events = append(events, a); return nil }
	calls := 0
	main := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/chat/completions" {
			t.Error(r.URL.Path)
		}
		w.Header().Set("Retry-After", "6")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"code":429}}`))
	}))
	defer main.Close()
	backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"length","message":{"content":"{\"final_text\":\"完成\"} trailing text"}}]}`))
	}))
	defer backup.Close()
	p := modelFor(main.URL, "", "mock", "", "")
	p.RouteID = "primary"
	b := modelFor(backup.URL, "", "mock", "", "")
	b.RouteID = "backup"
	m := newModel(config{Routes: []modelConfig{p, b}, FailureCooldown: time.Minute}, serviceHTTP())
	ans, err := m.ask(context.Background(), "answer", prompt("test", Fields{}), validateAnswer(false), record, func() error { return nil })
	require(t, err)
	if field(ans, "final_text") != "完成" {
		t.Fatal(ans)
	}
	_, err = m.ask(context.Background(), "filter_input", prompt("test", Fields{}), validateReview, record, func() error { return nil })
	if err == nil {
		t.Fatal("truncated moderation response was accepted")
	}
	if calls != 1 {
		t.Fatalf("primary called %d times despite Retry-After", calls)
	}
	found, used := false, false
	for _, e := range events {
		if e.Outcome == "recovered" && e.RouteID == "backup" {
			found = true
		}
		if e.Outcome == "provider_skipped" && e.RouteID == "primary" {
			used = true
		}
	}
	if !found || !used {
		t.Fatal(events)
	}
}
func TestPublicReplyAndLanguageContract(t *testing.T) {
	for in, want := range map[string]string{
		"<think>hidden</think>已完成 [1] https://example.com\n**來源：** hidden": "已完成",
		"已完成\n```go\nhttps://inside.test\n```":                             "已完成\n```go\nhttps://inside.test\n```",
		"推理：hidden": "",
		"&lt;analysis&gt;hidden&lt;/analysis&gt;公開": "公開",
		"<analysis>unmatched":                       "",
		"正文\n}```}```}```}```":                      "",
	} {
		if got := publicReply(in); got != want {
			t.Errorf("%q => %q, want %q", in, got, want)
		}
	}
	if utf16Len(publicReply(strings.Repeat("魚🐟", 1000))) > 2000 {
		t.Fatal("oversize reply")
	}
	if !strings.Contains(languagePrompt("你知唔知"), "香港") ||
		!strings.Contains(languagePrompt("試試看"), "臺灣") ||
		!strings.Contains(languagePrompt("Hello"), "明確") {
		t.Fatal("language routing")
	}
}

func TestReplayLegacySpool(t *testing.T) {
	entries, err := os.ReadDir("testdata/legacy-spool")
	require(t, err)
	if len(entries) != 1 {
		t.Fatalf("expected one legacy journal record, got %d", len(entries))
	}
	name := entries[0].Name()
	data, err := os.ReadFile(filepath.Join("testdata/legacy-spool", name))
	require(t, err)

	for _, driver := range []string{"duckdb", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			s := fixtureDB(t, driver, true)
			spool := t.TempDir()
			require(t, os.WriteFile(filepath.Join(spool, name), data, 0600))
			j, err := openJournal(spool, s.apply)
			require(t, err)
			t.Cleanup(func() { require(t, j.close()) })
			require(t, j.flush(t.Context()))

			var state, content string
			require(t, s.db.QueryRowContext(t.Context(), `
				SELECT t.state, m.content FROM turns t JOIN messages m ON m.id = t.id
				WHERE t.id = $1 AND t.channel_id = $2`, nextTestID(8), roomID).Scan(&state, &content))
			if state != "queued" || content != "原有待處理訊息" {
				t.Fatalf("unexpected replayed turn: %q, %q", state, content)
			}
		})
	}
}
