package bot

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/disgoorg/disgo/rest"
	"github.com/google/uuid"
)

type testDiscord struct {
	mu         sync.Mutex
	sent       map[string]Message
	deliveries chan Message
	next       int
	uncertain  bool
	limitTurn  string
	limited    bool
}

func (d *testDiscord) inspect(_ context.Context, s Scope) (*Observation, error) {
	o := s.Observation
	o.ObservedAt = nowISO()
	return &o, nil
}
func (d *testDiscord) history(context.Context, string, string, int) ([]Message, error) {
	return nil, nil
}
func (d *testDiscord) send(_ context.Context, _, id, text string) (Message, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.next++
	m := Message{ID: nextTestID(100 + d.next), AuthorID: "test-bot", Author: "test-bot", Role: "assistant", Bot: true,
		Text: text, CreatedAt: nowISO(), ReferenceID: &id, Attachments: []Attachment{}}
	d.sent[m.ID] = m
	return m, nil
}
func (d *testDiscord) edit(_ context.Context, _, id, text string) (Message, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	m, ok := d.sent[id]
	if !ok {
		return m, errors.New("unknown Thinking ID")
	}
	if val(m.ReferenceID) == d.limitTurn && !d.limited {
		d.limited = true
		return Message{}, &rest.Error{Response: &http.Response{
			StatusCode: http.StatusTooManyRequests, Header: http.Header{"Retry-After": {"0.15"}},
		}}
	}
	// A response received on Discord can still time out at the HTTP client.
	alreadySent := m.Text == text
	m.Text = text
	d.sent[id] = m
	if !alreadySent {
		d.deliveries <- m
	}
	if d.uncertain && val(m.ReferenceID) != d.limitTurn {
		d.uncertain = false
		return Message{}, errors.New("response lost after edit")
	}
	return m, nil
}
func (d *testDiscord) findThinking(context.Context, string, string, time.Time) (string, error) {
	return "", nil
}
func (d *testDiscord) discardThinking(context.Context, string, string) (bool, error) {
	return false, nil
}

type blockedModel struct {
	started        chan string
	release        chan struct{}
	inFlight, peak atomic.Int32
}

func (m *blockedModel) ask(ctx context.Context, stage string, p Prompt, valid func(Fields) bool, record Record, guard func() error) (Fields, error) {
	if err := guard(); err != nil {
		return nil, err
	}
	if stage != "answer" {
		return nil, fmt.Errorf("unexpected stage %s", stage)
	}
	var data conversationInput
	if err := decode([]byte(p[1].Content), &data, false); err != nil {
		return nil, err
	}
	count := m.inFlight.Add(1)
	defer m.inFlight.Add(-1)
	for {
		old := m.peak.Load()
		if old >= count || m.peak.CompareAndSwap(old, count) {
			break
		}
	}
	m.started <- data.Current.ID
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-m.release:
	}
	answer := Fields{"final_text": "答案 " + data.Current.ID}
	if !valid(answer) {
		return nil, errors.New("fixture does not pass validation")
	}
	return answer, nil
}
func readWithin[T any](t *testing.T, c <-chan T) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting on worker")
	}
	return *new(T)
}
func TestEightWorkersAndNinthWaitsForDelivery(t *testing.T) {
	for _, driver := range []string{"duckdb", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			db := fixtureDB(t, driver, true)
			j, err := openJournal(t.TempDir(), db.apply)
			require(t, err)
			defer j.close()
			flushCtx, flushStop := context.WithCancel(ctx)
			defer flushStop()
			flushDone := make(chan struct{})
			go func() {
				defer close(flushDone)
				a := &application{journal: j, fatal: make(chan error, 1)}
				a.flushLoop(flushCtx)
			}()
			defer func() { flushStop(); <-flushDone }()
			m := &blockedModel{started: make(chan string, 9), release: make(chan struct{}, 9)}
			d := &testDiscord{sent: map[string]Message{}, deliveries: make(chan Message, 9),
				uncertain: true, limitTurn: nextTestID(2)}
			builder := &contextBuilder{store: db, discord: d, botID: "test-bot", historyLimit: 20}
			w := &turnWorker{store: db, journal: j, discord: d, context: builder, conversation: &conversation{
				model: m, p: prompts{General: "你是測試機器人。"},
			}}
			channel := fixtureObservation(roomID)
			for i := 1; i <= 9; i++ {
				fixtureInput(ctx, t, db, channel, nextTestID(i), nextTestID(50+i), "mention", nil, "")
			}
			// A duplicate Gateway receipt and a duplicate replay cannot enqueue
			// a second turn, even while other messages are pending.
			fixtureInput(ctx, t, db, channel, nextTestID(1), nextTestID(51), "mention", nil, "")
			schedulerCtx, stopScheduler := context.WithCancel(context.Background())
			done := make(chan error, 1)
			go func() { done <- schedule(schedulerCtx, ctx, 8, db, w.process) }()
			defer func() { stopScheduler(); cancel(); require(t, readWithin(t, done)) }()
			active := map[string]bool{}
			for i := 0; i < 8; i++ {
				active[readWithin(t, m.started)] = true
			}
			if len(active) != 8 || active[nextTestID(9)] || m.peak.Load() != 8 || testQueueState(t, db, nextTestID(9)) != "queued" {
				t.Fatalf("started=%v, peak=%d", active, m.peak.Load())
			}
			m.release <- struct{}{}
			delivered := map[string]bool{}
			ninth := readWithin(t, m.started)
			if ninth != nextTestID(9) {
				t.Fatal(ninth)
			}
			for i := 0; i < 8; i++ {
				m.release <- struct{}{}
			}
			for i := 0; i < 9; i++ {
				message := readWithin(t, d.deliveries)
				id := val(message.ReferenceID)
				if delivered[id] || message.Text != "答案 "+id {
					t.Fatalf("duplicate or misrouted: %+v", message)
				}
				delivered[id] = true
			}
			stopScheduler()
			eventually := time.Now().Add(6 * time.Second)
			for time.Now().Before(eventually) {
				var count int
				require(t, db.db.QueryRow("SELECT count(*) FROM turns WHERE state='sent'").Scan(&count))
				if count == 9 {
					break
				}
				time.Sleep(time.Millisecond * 25)
			}
			for i := 1; i <= 9; i++ {
				id := nextTestID(i)
				var state, text string
				require(t, db.db.QueryRow("SELECT state,delivered_reply FROM turn_log WHERE message_id=$1", id).Scan(&state, &text))
				if state != "sent" || text != "答案 "+id {
					t.Fatalf("%s: %s %s", id, state, text)
				}
			}
			var limited int
			require(t, db.db.QueryRow("SELECT count(*) FROM audit_events WHERE turn_id = $1 AND stage = 'discord_edit' AND outcome = 'rate_limited'", d.limitTurn).Scan(&limited))
			if limited != 1 {
				t.Fatalf("expected an audited 429 before successful delivery, got %d", limited)
			}
		})
	}
}
func TestSameUserOrderAndDirectPriority(t *testing.T) {
	ctx := context.Background()
	s := fixtureDB(t, "duckdb", true)
	ch := fixtureObservation(roomID)
	for i := 1; i <= 4; i++ {
		who, tr := "a", "mention"
		if i == 1 {
			tr = "installed"
		}
		if i == 4 {
			who = "b"
		}
		fixtureInput(ctx, t, s, ch, nextTestID(i), who, tr, nil, "")
	}
	first, err := s.claim(ctx, nil, true, false, false)
	require(t, err)
	if first == nil || first.ID != nextTestID(2) {
		t.Fatalf("%+v", first)
	}
	second, err := s.claim(ctx, []string{first.ID}, true, false, false)
	require(t, err)
	if second == nil || second.ID != nextTestID(4) {
		t.Fatalf("%+v", second)
	}
	background, err := s.claim(ctx, []string{first.ID, second.ID}, true, false, true)
	require(t, err)
	if background == nil || background.ID != nextTestID(1) {
		t.Fatalf("%+v", background)
	}
	require(t, s.apply(ctx, uuid.NewString(), Entry{Kind: "finish", TurnID: first.ID, Outcome: "skipped"}))
	next, err := s.claim(ctx, []string{second.ID, background.ID}, false, false, false)
	require(t, err)
	if next == nil || !strings.HasSuffix(next.ID, "103") {
		t.Fatalf("%+v", next)
	}
}
