package bot

import (
	"context"
	"strings"
	"testing"

	disgobot "github.com/disgoorg/disgo/bot"
	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/events"
	"github.com/disgoorg/disgo/rest"
	"github.com/disgoorg/snowflake/v2"
)

type catchupREST struct {
	rest.Rest
	t       *testing.T
	channel discord.Channel
	msgs    []discord.Message
	before  string
	edit    *discord.MessageUpdate
}

func (r *catchupREST) GetChannel(id snowflake.ID, _ ...rest.RequestOpt) (discord.Channel, error) {
	if id.String() != roomID {
		r.t.Fatal("wrong channel")
	}
	return r.channel, nil
}
func (r *catchupREST) GetMessages(ch, around, before, after snowflake.ID, limit int, _ ...rest.RequestOpt) ([]discord.Message, error) {
	if ch.String() != roomID || around != 0 || after != 0 || limit != 100 {
		r.t.Fatal("wrong paging arguments")
	}
	r.before = before.String()
	return r.msgs, nil
}
func (r *catchupREST) UpdateInteractionResponse(app snowflake.ID, token string, update discord.MessageUpdate, _ ...rest.RequestOpt) (*discord.Message, error) {
	if app != sid("30") || token != "test-only" {
		r.t.Fatal("wrong interaction")
	}
	r.edit = &update
	return &discord.Message{}, nil
}

func TestCatchupCommandPublicAndJournal(t *testing.T) {
	store := fixtureDB(t, "duckdb", true)
	entries := []Entry{}
	journal, err := openJournal(t.TempDir(), func(ctx context.Context, id string, e Entry) error {
		entries = append(entries, e)
		return store.apply(ctx, id, e)
	})
	require(t, err)
	defer journal.close()
	var ch discord.GuildTextChannel
	require(t, decode([]byte(compactJSON(Fields{"id": roomID, "guild_id": guildID, "type": 0, "nsfw": false})), &ch, false))
	api := &catchupREST{t: t, channel: ch, msgs: catchupMessages(6, "PRIVATE_CHANNEL_TEXT")}
	client := &disgobot.Client{ApplicationID: sid("30"), Rest: api}
	a := &application{cfg: config{Catchup: defaultCatchup()}, client: client, gateway: &discordAPI{client: client}, store: store,
		journal: journal, conversation: &conversation{model: &catchupModel{t: t}}}
	flushCtx, cancel := context.WithCancel(t.Context())
	flushed := make(chan struct{})
	go func() { defer close(flushed); a.flushLoop(flushCtx) }()
	defer func() { cancel(); <-flushed }()
	i := catchupInvocation()
	var interaction discord.ApplicationCommandInteraction
	require(t, decode([]byte(compactJSON(Fields{"id": i.ID, "application_id": "30", "token": "test-only", "version": 1,
		"guild_id": guildID, "data": Fields{"id": "50", "name": "catchup", "type": 1}})), &interaction, false))
	acknowledged := false
	e := &events.ApplicationCommandInteractionCreate{ApplicationCommandInteraction: interaction,
		Respond: func(typ discord.InteractionResponseType, data discord.InteractionResponseData, _ ...rest.RequestOpt) error {
			if typ != discord.InteractionResponseTypeDeferredCreateMessage || data != nil {
				t.Fatal("catchup was not publicly deferred", typ, data)
			}
			acknowledged = true
			return nil
		}}
	require(t, a.command(t.Context(), interactionWork{event: e, i: i, channel: regularChannel(ch, nowISO()), canCatchup: true}))
	cancel()
	<-flushed
	require(t, journal.flush(t.Context()))
	if !acknowledged || api.edit == nil || api.before != i.ID {
		t.Fatal("missing defer, history fetch, or original-response edit")
	}
	if compactJSON(api.edit.AllowedMentions) != `{"parse":[],"roles":[],"users":[],"replied_user":false}` {
		t.Fatal("mentions not disabled", compactJSON(api.edit.AllowedMentions))
	}
	if !strings.Contains(val(api.edit.Content), "總覽") || !strings.Contains(val(api.edit.Content), "https://discord.com/channels/") {
		t.Fatal("summary links stripped", api.edit)
	}
	gotResult := false
	for _, e := range entries {
		if e.Kind == "command_result" {
			gotResult = true
			if e.Result.Reply != nil || e.Result.Public != "" || e.Result.Code != "catchup_summarized" {
				t.Fatal("summary persisted", e)
			}
		}
		if strings.Contains(compactJSON(e), "PRIVATE_CHANNEL_TEXT") || strings.Contains(compactJSON(e), "甲提出計畫") {
			t.Fatal("command journal leaked content", e)
		}
	}
	if !gotResult {
		t.Fatal("command_result missing")
	}
	var count int
	require(t, store.db.QueryRowContext(t.Context(), "SELECT count(*) FROM messages").Scan(&count))
	if count != 6 {
		t.Fatal("eligible messages not backfilled", count)
	}
}

func TestCatchupScopeChanges(t *testing.T) {
	model := &catchupModel{t: t}
	s := catchupService{cfg: defaultCatchup(), pages: &catchupPages{pages: [][]discord.Message{catchupMessages(6, "private")}},
		store: &catchupMemory{}, conversation: &conversation{model: model}, current: func(Scope) error { return errScopeChanged }}
	_, err := s.run(t.Context(), catchupInvocation(), Observation{ChannelID: roomID, GuildID: guildID}, 0, func(Audit) error { return nil })
	if err != errScopeChanged || len(model.stages) != 0 {
		t.Fatal("scope change did not prevent model call", err, model.stages)
	}
}
