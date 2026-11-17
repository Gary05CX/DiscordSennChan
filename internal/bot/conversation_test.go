package bot

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"reflect"
	"testing"
)

type modelStep struct {
	Stage string `json:"stage"`
	Value Fields `json:"value"`
}

type modelCall struct {
	Stage        string `json:"stage"`
	SystemSHA256 string `json:"systemSHA256"`
	Input        Fields `json:"input"`
}

type conversationFixture struct {
	Name    string            `json:"name"`
	Trigger string            `json:"trigger"`
	Adult   bool              `json:"adult"`
	Search  bool              `json:"search"`
	Input   conversationInput `json:"input"`
	Steps   []modelStep       `json:"steps"`
}

type conversationResult struct {
	Calls   []modelCall `json:"calls"`
	Events  []Audit     `json:"events"`
	Outcome string      `json:"outcome"`
	Reply   *string     `json:"reply"`
}

type fixtureModel struct {
	t      *testing.T
	steps  []modelStep
	result *conversationResult
}

func (m *fixtureModel) ask(_ context.Context, stage string, p Prompt, validate func(Fields) bool, _ Record, _ func() error) (Fields, error) {
	i := len(m.result.Calls)
	if i >= len(m.steps) || stage != m.steps[i].Stage {
		m.t.Fatalf("unexpected model stage %q at call %d", stage, i)
	}
	call := modelCall{Stage: stage, SystemSHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(p[0].Content)))}
	require(m.t, decode([]byte(p[1].Content), &call.Input, false))
	m.result.Calls = append(m.result.Calls, call)
	value := m.steps[i].Value
	if !validate(value) {
		m.t.Fatalf("%s rejected fixture %#v", stage, value)
	}
	return value, nil
}

func TestConversationContract(t *testing.T) {
	input := conversationInput{
		Current: contextMessage{ID: "600", ReferenceID: ptr("500"), AuthorID: "40", Author: "小魚",
			Role: "user", Text: "你知唔知今日點樣？", ImageText: "附圖文字", AttachmentCount: 1},
		History: []contextMessage{{ID: "500", AuthorID: "20", Author: "bot",
			Bot: true, Role: "assistant", Text: "前文"}},
	}
	input.Self.ID = "20"
	review := Fields{"verdict": "allow"}
	answer := Fields{"final_text": "<think>hidden</think>公開答案 [1] https://example.com"}
	cases := []conversationFixture{
		{"direct", "mention", false, false, input, []modelStep{{"answer", answer}}},
		{"background skip", "installed", false, false, input, []modelStep{{"decide", Fields{"action": "skip", "reason": "等候"}}}},
		{"adult review", "reply", true, false, input, []modelStep{
			{"filter_input", review}, {"answer", answer}, {"filter_output", Fields{"verdict": "reject"}},
		}},
		{"blocked search", "mention", false, true, input, []modelStep{
			{"draft", Fields{"search_query": "香港天氣"}}, {"search_gate", Fields{"public": false}}, {"answer", answer},
		}},
	}
	// Expected calls and outcomes were recorded from the previous runtime with an
	// isolated persona. This covers the contract without installing that runtime.
	raw, err := os.ReadFile("testdata/conversation.json")
	require(t, err)
	var expected []conversationResult
	require(t, decode(raw, &expected, false))
	if len(expected) != len(cases) {
		t.Fatalf("expected %d recorded cases, got %d", len(cases), len(expected))
	}
	p := prompts{
		General: "你是測試 Bot。",
		Adult:   "這是測試成人頻道人設。",
		Filter:  "這是測試審查提示。",
		Refusal: "這個要求無法處理。",
	}
	for i, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			actual := conversationResult{}
			service := conversation{model: &fixtureModel{t, tc.Steps, &actual}, p: p}
			if tc.Search {
				service.searchRoot = "disabled-by-fixture"
			}
			turn := Turn{Trigger: tc.Trigger, Scope: Scope{Adult: tc.Adult}}
			result, err := service.run(t.Context(), turn, tc.Input, func(a Audit) error {
				actual.Events = append(actual.Events, a)
				return nil
			}, func() error { return nil }, nil)
			require(t, err)
			actual.Outcome, actual.Reply = result.State, result.Reply
			if !reflect.DeepEqual(expected[i], actual) {
				t.Fatalf("conversation differs from the recorded result\nwant: %s\n got: %s", compactJSON(expected[i]), compactJSON(actual))
			}
		})
	}
}
