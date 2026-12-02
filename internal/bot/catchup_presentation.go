package bot

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type catchupLine struct {
	Index int    `json:"i"`
	Time  string `json:"t"`
	Name  string `json:"a"`
	Bot   bool   `json:"bot"`
	Reply int    `json:"re,omitempty"`
	Text  string `json:"x"`
}
type catchupData struct {
	Messages []Message
	Lines    []catchupLine
	Covered  int
	Skipped  int
	Bots     int
}
type catchupRelated struct{ Name, Kind, ID string }

var catchupMention = regexp.MustCompile(`<@!?([0-9]+)>`)
var catchupEmoji = regexp.MustCompile(`<a?:([a-zA-Z0-9_]+):[0-9]+>`)
var catchupURL = regexp.MustCompile(`(?i)(?:[a-z][a-z0-9+.-]*://|www\.|discord\.gg/)[^\s<>]*`)

func catchupRewrite(text string, names map[string]string) string {
	text = catchupMention.ReplaceAllStringFunc(text, func(s string) string {
		return "@" + first(names[catchupMention.FindStringSubmatch(s)[1]], "某人")
	})
	return catchupEmoji.ReplaceAllString(text, ":${1}:")
}
func catchupSanitize(text string) string {
	text = escapedReasoning.ReplaceAllString(text, "<${1}>")
	text = withoutMatchedReasoning(thinkMarkup, text)
	text = withoutMatchedReasoning(thinkBracket, text)
	text = thinkFence.ReplaceAllString(text, "")
	if leakedTag.MatchString(text) || reasoningHeading.MatchString(text) || repeatedClosing.MatchString(text) {
		return ""
	}
	text = linkLabel.ReplaceAllString(text, "${1}")
	text = catchupURL.ReplaceAllString(text, "")
	text = catchupRewrite(text, nil)
	text = strings.NewReplacer("@everyone", "@\u200beveryone", "@here", "@\u200bhere",
		"[", "", "]", "", "(", "", ")", "", "<", "", ">", "", "`", "", "*", "", "_", "", "\\", "").Replace(text)
	return strings.Join(strings.Fields(text), " ")
}
func prepareCatchup(scan catchupScan, cfg catchupConfig, self string, peers map[string]bool) catchupData {
	data := catchupData{}
	names := map[string]string{}
	fetched := scan.Fetched
	if fetched == nil {
		fetched = scan.Raw
	}
	for _, m := range fetched {
		s := snapshot(m, "user")
		names[s.AuthorID] = clip(s.Author, 80)
		for _, u := range m.Mentions {
			if names[u.ID.String()] == "" {
				names[u.ID.String()] = clip(u.EffectiveName(), 80)
			}
		}
	}
	// Raw REST pages are newest-first; presentation and indices are chronological.
	for _, m := range scan.Raw {
		if scan.Anchor != nil && m.ID == scan.Anchor.ID {
			continue
		}
		if !historyEligible(m, self, peers) || (peers[m.Author.ID.String()] && m.Author.ID.String() != self && !cfg.IncludePeerBots) || repeatedClosing.MatchString(m.Content) {
			if m.Author.Bot {
				data.Bots++
			}
			continue
		}
		role := "user"
		if m.Author.ID.String() == self {
			role = "assistant"
		}
		s := snapshot(m, role)
		s.Bot = m.Author.Bot || s.AuthorID == self || peers[s.AuthorID]
		if strings.TrimSpace(s.Text) == "" {
			for _, a := range s.Attachments {
				if strings.HasPrefix(val(a.ContentType), "image/") || a.Width != nil {
					s.Text = "[圖片]"
					break
				}
				s.Text = "[附件]"
			}
		}
		if strings.TrimSpace(s.Text) == "" {
			continue
		}
		data.Messages = append(data.Messages, s)
	}
	slices.Reverse(data.Messages)
	if len(data.Messages) > cfg.MaxMessages {
		data.Skipped = len(data.Messages) - cfg.MaxMessages
		data.Messages = data.Messages[data.Skipped:]
	}
	indices := map[string]int{}
	for j, m := range data.Messages {
		indices[m.ID] = j + 1
	}
	loc, _ := time.LoadLocation(cfg.Timezone)
	for j, m := range data.Messages {
		at, _ := parseTime(m.CreatedAt)
		data.Lines = append(data.Lines, catchupLine{j + 1, at.In(loc).Format("15:04"), clip(m.Author, 80), m.Bot,
			indices[val(m.ReferenceID)], clip(catchupRewrite(m.Text, names), 400)})
	}
	data.Covered = len(data.Messages)
	return data
}
func catchupRelatedItems(scan catchupScan, data catchupData, actor string) []catchupRelated {
	authors := map[string]string{}
	fetched := scan.Fetched
	if fetched == nil {
		fetched = scan.Raw
	}
	for _, m := range fetched {
		authors[m.ID.String()] = m.Author.ID.String()
	}
	items := []catchupRelated{}
	for _, m := range data.Messages {
		if m.AuthorID == actor {
			continue
		}
		kind := ""
		if strings.Contains(m.Text, "<@"+actor+">") || strings.Contains(m.Text, "<@!"+actor+">") {
			kind = "提到你"
		}
		if m.ReferenceID != nil {
			isActor := authors[*m.ReferenceID] == actor
			for _, raw := range scan.Raw {
				if raw.ID.String() != m.ID {
					continue
				}
				if raw.MessageReference != nil && raw.MessageReference.ChannelID != nil && *raw.MessageReference.ChannelID != raw.ChannelID {
					isActor = false
					break
				}
				if raw.ReferencedMessage != nil && raw.ReferencedMessage.Author.ID.String() == actor {
					isActor = true
				}
				break
			}
			if isActor {
				kind = "回覆了你"
			}
		}
		if kind != "" {
			items = append(items, catchupRelated{m.Author, kind, m.ID})
		}
		if len(items) == 5 {
			break
		}
	}
	return items
}
func chunkCatchup(lines []catchupLine, limit int) [][]catchupLine {
	chunks := [][]catchupLine{}
	start, size := 0, 2
	for j, line := range lines {
		n := utf16Len(compactJSON(line)) + 1
		if j > start && size+n > limit {
			chunks = append(chunks, lines[start:j])
			start, size = j, 2
		}
		size += n
	}
	if start < len(lines) {
		chunks = append(chunks, lines[start:])
	}
	return chunks
}
func renderCatchup(cfg catchupConfig, i Invocation, scan catchupScan, data catchupData, summary catchupSummary, hours int, listed bool) string {
	loc, _ := time.LoadLocation(cfg.Timezone)
	start, end := scan.Start.In(loc), scan.End.In(loc)
	header := fmt.Sprintf("📌 懶人包｜<#%s>｜%s → %s（約 %.1f 小時，共 %d 則）", val(i.ChannelID), start.Format("01/02 15:04"), end.Format("15:04"), max(0, end.Sub(start).Hours()), len(data.Messages))
	switch {
	case hours > 0:
		header += fmt.Sprintf("\n以下是最近 %d 小時的訊息（依頻道歷史範圍）。", hours)
	case scan.Anchor != nil:
		header += "\n你上次發言：[連結](<" + catchupLink(i, scan.Anchor.ID.String()) + ">)"
	case scan.Partial:
		header += "\n未找到上次發言，以下僅整理已讀取的最近訊息。"
	default:
		header += fmt.Sprintf("\n你超過 %d 小時沒有發言，以下是最近 %d 小時（依頻道歷史範圍）。", cfg.MaxHours, cfg.MaxHours)
	}
	notes := []string{}
	if data.Bots > 0 {
		notes = append(notes, fmt.Sprintf("略過 Bot 訊息 %d 則", data.Bots))
	}
	if data.Skipped > 0 {
		notes = append(notes, fmt.Sprintf("略過較舊 %d 則，只涵蓋最近 %d 則", data.Skipped, data.Covered))
	}
	if scan.Partial {
		notes = append(notes, "部分結果")
	}
	footer := ""
	if len(notes) > 0 {
		footer = "\n（" + strings.Join(notes, " / ") + "）"
	}
	// Reserve deterministic sections first, including partial/truncation notices.
	related := "▍與你有關："
	items := catchupRelatedItems(scan, data, i.ActorID)
	if len(items) == 0 {
		related += "沒有直接提及或回覆。"
	}
	for _, item := range items {
		line := clip(catchupSanitize(item.Name), 24) + " " + item.Kind + " [#](<" + catchupLink(i, item.ID) + ">)"
		if related != "▍與你有關：" {
			line = " / " + line
		}
		if utf16Len(header+"\n"+related+line+footer) > cfg.MaxReplyChars {
			break
		}
		related += line
	}
	if related == "▍與你有關：" {
		related += "有人提及或回覆你。"
	}
	refs := func(indices []int) string {
		var b strings.Builder
		for _, n := range indices {
			if n > 0 && n <= len(data.Messages) {
				b.WriteString(" [#" + strconv.Itoa(n) + "](<" + catchupLink(i, data.Messages[n-1].ID) + ">)")
			}
		}
		return b.String()
	}
	overview := catchupSanitize(summary.Overview)
	topics, open := []string{}, []string{}
	if listed {
		if len(data.Messages) == 0 {
			overview = "你上次發言後頻道沒有新訊息"
			if scan.Partial {
				overview = "目前未讀取到新訊息，這是部分結果。"
			}
		} else {
			overview = fmt.Sprintf("範圍內有 %d 則新訊息：", len(data.Messages))
			for j, m := range data.Messages[:min(5, len(data.Messages))] {
				topics = append(topics, clip(catchupSanitize(m.Author), 24)+"："+clip(catchupSanitize(data.Lines[j].Text), 80)+refs([]int{j + 1}))
			}
		}
	} else {
		for _, t := range summary.Topics {
			people := []string{}
			for _, p := range t.People {
				people = append(people, catchupSanitize(p))
			}
			name := "▍" + catchupSanitize(t.Title)
			if len(people) > 0 {
				name += "（" + strings.Join(people, "、") + "）"
			}
			topics = append(topics, name)
			for j, p := range t.Points {
				line := "・" + catchupSanitize(p)
				if j == 0 {
					line += refs(t.Refs)
				}
				topics = append(topics, line)
			}
		}
		for _, o := range summary.Open {
			open = append(open, "▍待回覆："+catchupSanitize(o.Text)+refs(o.Refs))
		}
	}
	compose := func() string {
		parts := []string{header}
		if overview != "" {
			parts = append(parts, overview)
		}
		parts = append(parts, topics...)
		parts = append(parts, related)
		parts = append(parts, open...)
		return strings.Join(parts, "\n") + footer
	}
	for utf16Len(compose()) > cfg.MaxReplyChars {
		switch {
		case len(open) > 0:
			open = open[:len(open)-1]
		case len(topics) > 0:
			topics = topics[:len(topics)-1]
			// Don't leave a topic heading behind after trimming its final point.
			if len(topics) > 0 && strings.HasPrefix(topics[len(topics)-1], "▍") {
				topics = topics[:len(topics)-1]
			}
		case overview != "":
			overview = clip(overview, max(0, utf16Len(overview)-(utf16Len(compose())-cfg.MaxReplyChars)))
		default:
			return header + "\n" + related + footer
		}
	}
	return compose()
}
