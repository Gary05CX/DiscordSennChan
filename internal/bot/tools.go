package bot

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"os"
	osexec "os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/disintegration/imaging"
)

type Evidence struct {
	Title   string `json:"title"`
	Snippet string `json:"snippet"`
	URL     string `json:"url"`
}
type SearchResult struct {
	Status  string      `json:"status"`
	Sources *[]Evidence `json:"sources,omitempty"`
}

var nonPublic = regexp.MustCompile(`(?i)@|https?:|www\.|discord\.gg|\d{8,}|\+\d[\d ()-]{7,}|\b(?:api[_ -]?key|bearer|password|token)\b`)

func searchQuery(raw string) string {
	q := strings.Join(strings.Fields(raw), " ")
	if n := utf16Len(q); n < 2 || n > 160 || nonPublic.MatchString(q) {
		return ""
	}
	return q
}
func getService(ctx context.Context, client *http.Client, address, key string, limit int64, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || resp.ContentLength > limit {
		return nil, errors.New("service response is unavailable")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if int64(len(body)) > limit {
		return nil, errors.New("service response exceeded size limit")
	}
	return body, err
}
func webSearch(ctx context.Context, client *http.Client, root, query string) ([]Evidence, error) {
	params := url.Values{"q": {query}, "format": {"json"}}
	data, err := getService(ctx, client, strings.TrimRight(root, "/")+"/search?"+params.Encode(), "", 8<<20, 5*time.Second)
	if err != nil {
		return nil, err
	}
	var envelope struct {
		Results []any `json:"results"`
	}
	if err := decode(data, &envelope, false); err != nil {
		return nil, err
	}
	if envelope.Results == nil {
		return nil, errors.New("invalid search response")
	}
	result := []Evidence{}
	seen := map[string]bool{}
	for _, row := range envelope.Results {
		item, ok := row.(map[string]any)
		if !ok {
			continue
		}
		title, ok := item["title"].(string)
		if !ok {
			continue
		}
		snippet, ok := item["content"].(string)
		if _, exists := item["content"]; exists && !ok {
			continue
		}
		link, ok := item["url"].(string)
		if !ok {
			continue
		}
		u, err := url.Parse(link)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
			continue
		}
		if u.Path == "" {
			u.Path = "/"
		}
		k := u.String()
		if seen[k] {
			continue
		}
		seen[k] = true
		result = append(result, Evidence{Title: clip(title, 200), Snippet: clip(snippet, 600), URL: k})
		if len(result) == 5 {
			break
		}
	}
	return result, nil
}

const maxImageBytes = 5 << 20
const maxImagePixels = 12_000_000

func eligibleImage(a Attachment) bool {
	u, e := url.Parse(a.URL)
	if e != nil || u.Scheme != "https" || u.User != nil || (u.Host != "cdn.discordapp.com" && u.Host != "media.discordapp.net") ||
		!strings.HasPrefix(u.Path, "/attachments/") || a.Bytes <= 0 || a.Bytes > maxImageBytes {
		return false
	}
	w, h := val(a.Width), val(a.Height)
	if w < 0 || h < 0 || (h > 0 && w > maxImagePixels/h) {
		return false
	}
	if a.ContentType != nil {
		return *a.ContentType == "image/png" || *a.ContentType == "image/jpeg"
	}
	ext := strings.ToLower(filepath.Ext(a.Filename))
	return ext == ".png" || ext == ".jpg" || ext == ".jpeg"
}

type imageReader struct {
	sem    chan struct{}
	client *http.Client
}

func (r *imageReader) read(ctx context.Context, a Attachment) (string, error) {
	if !eligibleImage(a) {
		return "", errors.New("unsupported image")
	}
	select {
	case r.sem <- struct{}{}:
		defer func() { <-r.sem }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	data, err := getService(ctx, r.client, a.URL, "", maxImageBytes, 5*time.Second)
	if err != nil {
		return "", err
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || (format != "png" && format != "jpeg") || cfg.Height < 1 || cfg.Width < 1 || cfg.Width > maxImagePixels/cfg.Height {
		return "", errors.New("unsupported image")
	}
	img, err := imaging.Decode(bytes.NewReader(data), imaging.AutoOrientation(true))
	if err != nil {
		return "", err
	}
	if img.Bounds().Dx() > 2200 || img.Bounds().Dy() > 2200 {
		img = imaging.Fit(img, 2200, 2200, imaging.Lanczos)
	}
	var pixels bytes.Buffer
	if err := png.Encode(&pixels, img); err != nil {
		return "", err
	}
	run, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	ocr := osexec.CommandContext(run, "tesseract", "stdin", "stdout", "-l", "chi_tra+chi_sim+eng", "--psm", "11")
	ocr.Stdin = &pixels
	for _, k := range []string{"PATH", "LANG", "TESSDATA_PREFIX", "SystemRoot", "SYSTEMROOT"} {
		if v, ok := os.LookupEnv(k); ok {
			ocr.Env = append(ocr.Env, fmt.Sprintf("%s=%s", k, v))
		}
	}
	ocr.Env = append(ocr.Env, "OMP_THREAD_LIMIT=1")
	out, err := ocr.Output()
	if err != nil {
		return "", errors.New("ocr_failed")
	}
	return clip(strings.TrimSpace(string(out)), 1200), nil
}

type prices struct{ Input, Cache, Output *float64 }

func waferPrices(ctx context.Context, client *http.Client, c modelConfig) *prices {
	const wafer = "https://pass.wafer.ai/v1"
	if strings.TrimRight(c.BaseURL, "/") != wafer {
		return nil
	}
	raw, err := getService(ctx, client, wafer+"/models", c.Key, 8<<20, 5*time.Second)
	if err != nil {
		return nil
	}
	var catalog struct {
		Data []struct {
			ID    string `json:"id"`
			Wafer struct {
				Pricing map[string]any `json:"pricing"`
			} `json:"wafer"`
		} `json:"data"`
	}
	if err := decode(raw, &catalog, false); err != nil {
		return nil
	}
	for _, card := range catalog.Data {
		if !strings.EqualFold(card.ID, c.Model) {
			continue
		}
		p := card.Wafer.Pricing
		if p["currency"] != "usd" {
			return nil
		}
		unit := func(prefix string) *float64 {
			for _, u := range []struct {
				name  string
				scale float64
			}{{"_microcents_per_million", 100_000_000}, {"_cents_per_million", 100}} {
				v := p[prefix+u.name]
				if v == nil {
					continue
				}
				n, ok := v.(interface{ Float64() (float64, error) })
				if !ok {
					return nil
				}
				value, err := n.Float64()
				if err != nil || value < 0 {
					return nil
				}
				return ptr(value / u.scale)
			}
			return nil
		}
		return &prices{Input: unit("input"), Cache: unit("cache_read"), Output: unit("output")}
	}
	return nil
}
