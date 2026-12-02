package bot

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/disgoorg/disgo"
	disgobot "github.com/disgoorg/disgo/bot"
	"github.com/disgoorg/disgo/cache"
	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/gateway"
	"github.com/disgoorg/disgo/rest"
	"github.com/disgoorg/snowflake/v2"
)

type discordAPI struct {
	client *disgobot.Client
	peers  map[string]bool
}

type discordTransport struct{ base http.RoundTripper }

func (t discordTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := t.base.RoundTrip(req)
	if err == nil && res.StatusCode == http.StatusTooManyRequests {
		// Disgo's bucket limiter parses integer seconds. Round up fractional
		// Retry-After values so the next request respects the whole delay.
		wait := retryAfter(res.Header.Get("Retry-After"))
		res.Header.Set("Retry-After", strconv.FormatInt(int64((wait+time.Second-1)/time.Second), 10))
	}
	return res, err
}

func makeDiscord(c Credentials, opts ...disgobot.ConfigOpt) (client *disgobot.Client, err error) {
	logger := slog.New(slog.DiscardHandler)
	base := []disgobot.ConfigOpt{
		disgobot.WithLogger(logger),
		disgobot.WithGatewayConfigOpts(gateway.WithIntents(gateway.IntentGuilds, gateway.IntentGuildMessages,
			gateway.IntentMessageContent, gateway.IntentDirectMessages)),
		disgobot.WithCacheConfigOpts(cache.WithCaches(cache.FlagGuilds, cache.FlagChannels, cache.FlagRoles, cache.FlagMembers),
			cache.WithMemberCachePolicy(func(m discord.Member) bool { return client != nil && m.User.ID == client.ApplicationID })),
		disgobot.WithRestClientConfigOpts(rest.WithHTTPClient(&http.Client{Timeout: 10 * time.Second,
			Transport:     discordTransport{base: http.DefaultTransport},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}),
			rest.WithRateLimiterConfigOpts(rest.WithMaxRetries(0), rest.WithRateLimiterLogger(logger))),
	}
	client, err = disgo.New(c.Token, append(base, opts...)...)
	if err != nil {
		return nil, errors.New("invalid Discord bot token configuration")
	}
	if c.ApplicationID != "" && client.ApplicationID.String() != c.ApplicationID {
		client.Close(context.Background())
		return nil, errors.New("DISCORD_APPLICATION_ID does not match this bot token")
	}
	return client, nil
}

func sid(id string) snowflake.ID { v, _ := snowflake.Parse(id); return v }
func textID(id *snowflake.ID) *string {
	if id == nil || *id == 0 {
		return nil
	}
	return ptr(id.String())
}
func regular(m discord.Message) bool {
	return m.WebhookID == nil && (m.Type == discord.MessageTypeDefault || m.Type == discord.MessageTypeReply)
}
func regularChannel(ch discord.Channel, observed string) *Observation {
	c, ok := ch.(interface {
		discord.GuildChannel
		NSFW() bool
	})
	if !ok || ch.Type() != discord.ChannelTypeGuildText {
		return nil
	}
	return &Observation{GuildID: c.GuildID().String(), ChannelID: c.ID().String(), Adult: c.NSFW(), ObservedAt: observed}
}
func snapshot(m discord.Message, role string) Message {
	at := m.CreatedAt
	if at.IsZero() {
		at = m.ID.Time()
	}
	author := m.Author.EffectiveName()
	if m.Member != nil {
		author = first(val(m.Member.Nick), author)
	}
	data := Message{ID: m.ID.String(), AuthorID: m.Author.ID.String(), Author: author, Role: role,
		Bot: m.Author.Bot, Text: m.Content, CreatedAt: iso(at), Attachments: []Attachment{}}
	if m.MessageReference != nil {
		data.ReferenceID = textID(m.MessageReference.MessageID)
	}
	for _, a := range m.Attachments {
		data.Attachments = append(data.Attachments, Attachment{ID: a.ID.String(), Filename: a.Filename, URL: a.URL, ContentType: a.ContentType,
			Bytes: int64(a.Size), Width: a.Width, Height: a.Height})
	}
	return data
}
func (d *discordAPI) channel(ctx context.Context, id snowflake.ID) (discord.Channel, error) {
	return d.client.Rest.GetChannel(id, rest.WithCtx(ctx))
}
func (d *discordAPI) inspect(ctx context.Context, s Scope) (*Observation, error) {
	ch, err := d.channel(ctx, sid(s.ChannelID))
	if err != nil {
		if rejected(err) != nil {
			return nil, nil
		}
		return nil, err
	}
	o := regularChannel(ch, nowISO())
	if o == nil || o.GuildID != s.GuildID {
		return nil, nil
	}
	guild := ch.(discord.GuildChannel)
	if _, ok := d.client.Caches.Role(guild.GuildID(), guild.GuildID()); !ok {
		roles, err := d.client.Rest.GetRoles(guild.GuildID(), rest.WithCtx(ctx))
		if err != nil {
			if rejected(err) != nil {
				return nil, nil
			}
			return nil, err
		}
		for _, role := range roles {
			d.client.Caches.AddRole(role)
		}
	}
	member, ok := d.client.Caches.Member(guild.GuildID(), d.client.ApplicationID)
	if !ok {
		m, err := d.client.Rest.GetMember(guild.GuildID(), d.client.ApplicationID, rest.WithCtx(ctx))
		if err != nil {
			if rejected(err) != nil {
				return nil, nil
			}
			return nil, err
		}
		member = *m
		d.client.Caches.AddMember(member)
	}
	if !d.client.Caches.MemberPermissionsInChannel(guild, member).Has(discord.PermissionViewChannel, discord.PermissionSendMessages) {
		return nil, nil
	}
	return o, nil
}
func (d *discordAPI) historyPage(ctx context.Context, ch, before string, limit int) ([]discord.Message, error) {
	return d.client.Rest.GetMessages(sid(ch), 0, sid(before), 0, limit, rest.WithCtx(ctx))
}
func historyEligible(m discord.Message, self string, peers map[string]bool) bool {
	return regular(m) && m.Content != thinkingText && (!m.Author.Bot || m.Author.ID.String() == self || peers[m.Author.ID.String()])
}
func (d *discordAPI) history(ctx context.Context, ch, before string, limit int) ([]Message, error) {
	h, err := d.historyPage(ctx, ch, before, limit)
	if err != nil {
		return nil, err
	}
	out := []Message{}
	for _, m := range h {
		if !historyEligible(m, d.client.ApplicationID.String(), d.peers) {
			continue
		}
		role := "user"
		if m.Author.ID == d.client.ApplicationID {
			role = "assistant"
		}
		out = append(out, snapshot(m, role))
	}
	return out, nil
}
func noMentions() *discord.AllowedMentions {
	return &discord.AllowedMentions{Parse: []discord.AllowedMentionType{}, Roles: []snowflake.ID{}, Users: []snowflake.ID{}}
}
func rateLimitDelay(err error) (time.Duration, bool) {
	var e *rest.Error
	if errors.As(err, &e) && e.Response != nil && e.Response.StatusCode == http.StatusTooManyRequests {
		return max(150*time.Millisecond, retryAfter(e.Response.Header.Get("Retry-After"))), true
	}
	return 0, false
}
func rejected(err error) *rejectedDelivery {
	var e *rest.Error
	if errors.As(err, &e) && e.Response != nil &&
		e.Response.StatusCode >= 400 && e.Response.StatusCode < 500 {
		if e.Response.StatusCode == 429 {
			return &rejectedDelivery{"rate_limited"}
		}
		return &rejectedDelivery{fmt.Sprint(int(e.Code))}
	}
	return nil
}
func (d *discordAPI) send(ctx context.Context, ch, ref, text string) (Message, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	m, err := d.client.Rest.CreateMessage(sid(ch), discord.MessageCreate{
		Nonce: ref, EnforceNonce: true, Content: text, AllowedMentions: noMentions(),
		MessageReference: &discord.MessageReference{MessageID: ptr(sid(ref)), FailIfNotExists: true},
		Flags:            discord.MessageFlagSuppressEmbeds,
	}, rest.WithCtx(ctx))
	if err != nil {
		if e := rejected(err); e != nil && e.code != "rate_limited" {
			return Message{}, e
		}
		return Message{}, err
	}
	return snapshot(*m, "assistant"), nil
}
func (d *discordAPI) edit(ctx context.Context, ch, id, text string) (Message, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	m, err := d.client.Rest.UpdateMessage(sid(ch), sid(id), discord.NewMessageUpdate().WithContent(text).WithAllowedMentions(noMentions()), rest.WithCtx(ctx))
	if err != nil {
		if e := rejected(err); e != nil && e.code != "rate_limited" {
			return Message{}, e
		}
		return Message{}, err
	}
	return snapshot(*m, "assistant"), nil
}
func (d *discordAPI) findThinking(ctx context.Context, ch, ref string, at time.Time) (string, error) {
	after := snowflake.ID((at.Add(-5*time.Second).UnixMilli() - 1420070400000) << 22)
	msgs, err := d.client.Rest.GetMessages(sid(ch), 0, 0, after, 100, rest.WithCtx(ctx))
	if err != nil {
		return "", err
	}
	for _, m := range msgs {
		if m.Author.ID == d.client.ApplicationID && m.Content == thinkingText && m.EditedTimestamp == nil &&
			m.MessageReference != nil && val(m.MessageReference.MessageID).String() == ref {
			return m.ID.String(), nil
		}
	}
	return "", nil
}
func (d *discordAPI) discardThinking(ctx context.Context, ch, id string) (bool, error) {
	m, err := d.client.Rest.GetMessage(sid(ch), sid(id), rest.WithCtx(ctx))
	if err != nil {
		if r := rejected(err); r != nil && r.code == "10008" {
			return false, nil
		}
		return false, err
	}
	if m.Author.ID != d.client.ApplicationID || m.Content != thinkingText || m.EditedTimestamp != nil {
		return false, nil
	}
	err = d.client.Rest.DeleteMessage(sid(ch), sid(id), rest.WithCtx(ctx))
	return err == nil, err
}
func (d *discordAPI) isExplicit(m discord.Message) (trigger string, reference *discord.Message, lookupFailed bool) {
	botID := d.client.ApplicationID
	if strings.Contains(m.Content, "<@"+botID.String()+">") || strings.Contains(m.Content, "<@!"+botID.String()+">") {
		if slices.ContainsFunc(m.Mentions, func(u discord.User) bool { return u.ID == botID }) {
			trigger = "mention"
		}
	}
	r := m.MessageReference
	if m.Type != discord.MessageTypeReply || r == nil || r.MessageID == nil || (r.ChannelID != nil && *r.ChannelID != m.ChannelID) {
		return
	}
	reference = m.ReferencedMessage
	return
}
func (d *discordAPI) trigger(ctx context.Context, m discord.Message, installed bool) (trigger string, reference *discord.Message, lookupFailed bool) {
	trigger, reference, _ = d.isExplicit(m)
	r := m.MessageReference
	validRef := m.Type == discord.MessageTypeReply && r != nil && r.MessageID != nil && (r.ChannelID == nil || *r.ChannelID == m.ChannelID)
	if validRef {
		if reference == nil {
			var err error
			reference, err = d.client.Rest.GetMessage(m.ChannelID, *r.MessageID, rest.WithCtx(ctx))
			lookupFailed = trigger == "" && err != nil
		}
		if trigger == "" && reference != nil && reference.Author.ID == d.client.ApplicationID {
			trigger = "reply"
		}
	}
	if trigger == "" && installed {
		trigger = "installed"
	}
	return
}
