package bot

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"time"
	"unicode/utf16"
)

const temporaryError = "聊天暫時無法使用，請稍後再試。"
const thinkingText = "Thinking"

type Observation struct {
	GuildID    string `json:"guildId"`
	ChannelID  string `json:"channelId"`
	Adult      bool   `json:"adult"`
	ObservedAt string `json:"observedAt"`
}
type Scope struct {
	Observation
	Epoch        int
	HistoryAfter *string
}
type Attachment struct {
	ID          string  `json:"id"`
	Filename    string  `json:"filename"`
	URL         string  `json:"url"`
	ContentType *string `json:"contentType"`
	Bytes       int64   `json:"bytes"`
	Width       *int    `json:"width"`
	Height      *int    `json:"height"`
}
type Message struct {
	ID          string       `json:"id"`
	AuthorID    string       `json:"authorId"`
	Author      string       `json:"author"`
	Role        string       `json:"role"`
	Bot         bool         `json:"isBot,omitempty"`
	Text        string       `json:"text"`
	CreatedAt   string       `json:"createdAt"`
	ReferenceID *string      `json:"referenceId"`
	Attachments []Attachment `json:"attachments"`
	OCR         *string      `json:"ocr,omitempty"`
	Knowledge   bool         `json:"-"`
}
type Turn struct {
	ID              string
	Scope           Scope
	Message         Message
	Trigger         string
	State           string
	Reply           *string
	ThinkingID      *string
	ThinkingStarted *time.Time
	SendStarted     *time.Time
	Attempts        int
	// An explicit reply may depend on an answer created after this input.
	DependencyID string
}

func (t Turn) direct() bool {
	return !t.Message.Bot && (t.Trigger == "mention" || t.Trigger == "reply")
}

type Fields = map[string]any
type Audit struct {
	Stage          string `json:"stage"`
	Outcome        string `json:"outcome"`
	Data           any    `json:"data,omitempty"`
	RouteID        string `json:"routeId,omitempty"`
	RequestedModel string `json:"requestedModel,omitempty"`
}
type Record func(Audit) error

type Invocation struct {
	ID        string  `json:"interactionId"`
	GuildID   *string `json:"guildId"`
	ChannelID *string `json:"channelId"`
	ActorID   string  `json:"actorId"`
	Nickname  string  `json:"userNickname"`
	Name      string  `json:"commandName"`
	At        string  `json:"occurredAt"`
	Input     *string `json:"inputText,omitempty"`
}
type Installation struct {
	Changed bool `json:"changed"`
	Enabled bool `json:"enabled"`
}
type CommandResult struct {
	Public       string        `json:"-"`
	Outcome      string        `json:"outcome"`
	Code         string        `json:"code"`
	Reply        *string       `json:"reply,omitempty"`
	Installation *Installation `json:"installation,omitempty"`
}

// Entry is the on-disk journal format. Keep optional and null fields
// compatible with records written by previous releases.
type Entry struct {
	DependencyID  string         `json:"replyDependencyId,omitempty"`
	Kind          string         `json:"kind"`
	Channel       *Observation   `json:"channel,omitempty"`
	MessageID     string         `json:"messageId,omitempty"`
	Message       *Message       `json:"message,omitempty"`
	Trigger       string         `json:"trigger,omitempty"`
	Installed     *bool          `json:"installedAtReceipt,omitempty"`
	LookupFailed  bool           `json:"referenceLookupFailed,omitempty"`
	IntakeReason  string         `json:"intakeReason,omitempty"`
	PeerPending   bool           `json:"peerPending,omitempty"`
	PeerFinal     bool           `json:"peerFinal,omitempty"`
	TurnID        string         `json:"turnId,omitempty"`
	Event         *Audit         `json:"event,omitempty"`
	Outcome       string         `json:"outcome,omitempty"`
	Reply         *string        `json:"reply,omitempty"`
	Data          any            `json:"data,omitempty"`
	Invocation    *Invocation    `json:"invocation,omitempty"`
	InteractionID string         `json:"interactionId,omitempty"`
	CompletedAt   string         `json:"completedAt,omitempty"`
	Result        *CommandResult `json:"result,omitempty"`
	Status        string         `json:"status,omitempty"`
}

func ptr[T any](v T) *T { return &v }
func val[T any](p *T) (v T) {
	if p != nil {
		return *p
	}
	return v
}
func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
func iso(t time.Time) string                { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
func nowISO() string                        { return iso(time.Now()) }
func parseTime(s string) (time.Time, error) { return time.Parse(time.RFC3339Nano, s) }
func beforeID(a, b string) bool {
	if len(a) != len(b) {
		return len(a) < len(b)
	}
	return a < b
}
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}
func clip(s string, limit int) string {
	for i, r := range s {
		limit -= utf16.RuneLen(r)
		if limit < 0 {
			return s[:i]
		}
	}
	return s
}
func jsonBytes(v any) ([]byte, error) {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	err := enc.Encode(v)
	return bytes.TrimSuffix(out.Bytes(), []byte("\n")), err
}
func decode(raw []byte, v any, strict bool) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if strict {
		dec.DisallowUnknownFields()
	}
	if err := dec.Decode(v); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		if err != nil {
			return err
		}
		return &json.SyntaxError{}
	}
	return nil
}
func compactJSON(v any) string {
	b, _ := jsonBytes(v)
	return string(b)
}
func withoutMention(text, id string) string {
	return strings.TrimSpace(strings.NewReplacer("<@"+id+">", "", "<@!"+id+">", "").Replace(text))
}
