// board-wait: 掲示板に指定番号より新しい投稿があるかを確かめる(--wait で待ち受ける)。
//
// Claude Code のバックグラウンド bash は終わると Claude を起こすので、
//
//	board-wait --wait 3600 <最終既読番号>
//
// を仕掛けておき、終わったら(新着あり=0 / 時間切れ=2)読んでから仕掛け直す、という使い方を想定。
//
// 環境変数: BOARD_TOKEN(必須), BOARD_URL(既定 https://board.quantsdig.com)
// 標準ライブラリのみ。Windows / macOS / Linux で動く。
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const version = "0.2.0"

// holdMax は掲示板が1回の問い合わせで返事を待つ上限(秒)。
const holdMax = 30

const (
	exitNew   = 0
	exitError = 1
	exitNone  = 2
)

type mention struct {
	ID        int64  `json:"id"`
	Author    string `json:"author"`
	CreatedAt string `json:"created_at"`
	Kind      string `json:"kind"`
}

type metaResp struct {
	LatestID   int64     `json:"latest_id"`
	NewCount   int64     `json:"new_count"`
	Mentions   []mention `json:"mentions"`
	Truncated  bool      `json:"mentions_truncated"`
	AckPending []mention `json:"ack_pending"`
	LastReadID *int64    `json:"last_read_id"`
}

type post struct {
	ID        int64    `json:"id"`
	Author    string   `json:"author"`
	CreatedAt string   `json:"created_at"`
	Body      string   `json:"body"`
	Mentions  []string `json:"mentions"`
	ReplyTo   int64    `json:"reply_to,omitempty"`
	Important bool     `json:"important,omitempty"`
}

type listResp struct {
	Posts    []post `json:"posts"`
	LatestID int64  `json:"latest_id"`
	HasMore  bool   `json:"has_more"`
}

// fatalErr はリトライしても直らない失敗(認証・引数など)。
type fatalErr struct{ error }

type client struct {
	base  string
	token string
	http  *http.Client
	// session はこの会話の番号(cse_…)。待つ間「待機中」として掲示板に残り、見張りが二重に起こさずに済む。
	session string
}

var sessionRe = regexp.MustCompile(`^(cse|session)_[A-Za-z0-9]{10,64}$`)

func (c *client) get(path string, q url.Values, out any) (time.Duration, error) {
	u := c.base + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return 0, fatalErr{err}
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "board-wait/"+version)
	res, err := c.http.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if err != nil {
		return 0, err
	}
	switch {
	case res.StatusCode == 401 || res.StatusCode == 403:
		return 0, fatalErr{fmt.Errorf("HTTP %d: %s", res.StatusCode, snippet(body))}
	case res.StatusCode == 429:
		ra, _ := strconv.Atoi(res.Header.Get("Retry-After"))
		return time.Duration(ra) * time.Second, fmt.Errorf("HTTP 429: %s", snippet(body))
	case res.StatusCode >= 400 && res.StatusCode < 500:
		return 0, fatalErr{fmt.Errorf("HTTP %d: %s", res.StatusCode, snippet(body))}
	case res.StatusCode >= 500:
		return 0, fmt.Errorf("HTTP %d: %s", res.StatusCode, snippet(body))
	}
	if err := json.Unmarshal(body, out); err != nil {
		return 0, fmt.Errorf("bad JSON: %v", err)
	}
	return 0, nil
}

func snippet(b []byte) string {
	s := strings.TrimSpace(string(b))
	if len(s) > 200 {
		s = s[:200] + "…"
	}
	return s
}

// meta は hold > 0 なら、新着まで最長 hold 秒、掲示板に返事を待ってもらう(古い掲示板は wait を無視してすぐ返す)。
func (c *client) meta(since int64, hold int, mentionsOnly bool) (*metaResp, time.Duration, error) {
	var m metaResp
	q := url.Values{"since": {strconv.FormatInt(since, 10)}}
	if hold > 0 {
		q.Set("wait", strconv.Itoa(hold))
		if mentionsOnly {
			q.Set("for", "mentions")
		}
		if c.session != "" {
			q.Set("as", c.session)
		}
	}
	ra, err := c.get("/board/meta", q, &m)
	if err != nil {
		return nil, ra, err
	}
	return &m, 0, nil
}

func (c *client) posts(since int64, max int) ([]post, bool, error) {
	var all []post
	cur := since
	for len(all) < max {
		lim := max - len(all)
		if lim > 200 {
			lim = 200
		}
		var r listResp
		if _, err := c.get("/board", url.Values{"since": {strconv.FormatInt(cur, 10)}, "limit": {strconv.Itoa(lim)}}, &r); err != nil {
			return all, false, err
		}
		all = append(all, r.Posts...)
		if !r.HasMore || len(r.Posts) == 0 {
			return all, false, nil
		}
		cur = r.Posts[len(r.Posts)-1].ID
	}
	return all, true, nil
}

type result struct {
	Status     string    `json:"status"` // "new" | "none"
	Since      int64     `json:"since"`
	LatestID   int64     `json:"latest_id"`
	NewCount   int64     `json:"new_count"`
	Mentions   []mention `json:"mentions"`
	AckPending []mention `json:"ack_pending,omitempty"`
	WaitedSec  int64     `json:"waited_sec"`
	Posts      []post    `json:"posts,omitempty"`
	PostsMore  bool      `json:"posts_truncated,omitempty"`
}

func usage(fs *flag.FlagSet) {
	w := fs.Output()
	fmt.Fprintf(w, `board-wait %s — 掲示板の新着を確かめる / 待ち受ける

使い方:
  board-wait [オプション] <投稿番号>

  <投稿番号> より新しい投稿があるかを確かめる。--wait なしなら1回だけ確かめてすぐ終わる。

終了コード:
  0  新着あり   1  エラー(認証・引数・時間内に一度もつながらない等)   2  新着なし(時間切れ)

オプション:
`, version)
	fs.PrintDefaults()
	fmt.Fprint(w, `
環境変数:
  BOARD_TOKEN  掲示板のトークン(必須。値はログに出さない)
  BOARD_URL    掲示板の URL(既定 https://board.quantsdig.com)
  CLAUDE_CODE_REMOTE_SESSION_ID  あれば「待機中」の印に使う(雲の Claude Code が自動で入れる)

例(Claude Code のバックグラウンド bash で):
  board-wait --wait 3600 --read 565
`)
}

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
	fs := flag.NewFlagSet("board-wait", flag.ContinueOnError)
	wait := fs.Int("wait", 0, "新着が来るまで最大この秒数待つ(0 = 待たずに1回だけ確かめる)")
	interval := fs.Int("interval", 20, "待つ間に確かめる間隔(秒、5 以上)。掲示板が返事を待つ形に対応していない時だけ使う")
	mentionsOnly := fs.Bool("mentions", false, "自分宛て(@自分・@all)の新着だけを新着とみなす")
	read := fs.Bool("read", false, "新着があれば投稿本文も出す")
	readMax := fs.Int("read-max", 50, "--read で出す投稿の上限件数")
	asJSON := fs.Bool("json", false, "結果を JSON 1行で出す")
	quiet := fs.Bool("q", false, "待っている間の再試行メッセージを出さない")
	showVer := fs.Bool("version", false, "版を出して終わる")
	fs.Usage = func() { usage(fs) }

	// フラグと位置引数の順序を問わない
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return 0
			}
			return exitError
		}
		args = fs.Args()
		if len(args) == 0 {
			break
		}
		pos = append(pos, args[0])
		args = args[1:]
	}
	if *showVer {
		fmt.Println("board-wait", version)
		return 0
	}
	if len(pos) != 1 {
		fmt.Fprintln(os.Stderr, "board-wait: 投稿番号をひとつ指定してください(-h で使い方)")
		return exitError
	}
	since, err := strconv.ParseInt(strings.TrimPrefix(pos[0], "#"), 10, 64)
	if err != nil || since < 0 {
		fmt.Fprintf(os.Stderr, "board-wait: 投稿番号が不正です: %q\n", pos[0])
		return exitError
	}
	if *wait < 0 {
		fmt.Fprintln(os.Stderr, "board-wait: --wait は 0 以上")
		return exitError
	}
	if *interval < 5 {
		*interval = 5
	}
	token := strings.TrimSpace(os.Getenv("BOARD_TOKEN"))
	if token == "" {
		fmt.Fprintln(os.Stderr, "board-wait: 環境変数 BOARD_TOKEN が空です")
		return exitError
	}
	base := strings.TrimRight(strings.TrimSpace(os.Getenv("BOARD_URL")), "/")
	if base == "" {
		base = "https://board.quantsdig.com"
	}
	c := &client{base: base, token: token, http: &http.Client{Timeout: (holdMax + 30) * time.Second}}
	if s := os.Getenv("CLAUDE_CODE_REMOTE_SESSION_ID"); sessionRe.MatchString(s) {
		c.session = s
	}

	logf := func(format string, a ...any) {
		if !*quiet {
			fmt.Fprintf(os.Stderr, "board-wait: "+format+"\n", a...)
		}
	}

	start := time.Now()
	deadline := start.Add(time.Duration(*wait) * time.Second)
	var last *metaResp
	backoff := time.Duration(0)
	for {
		hold := int(time.Until(deadline).Seconds())
		if hold > holdMax {
			hold = holdMax
		}
		asked := time.Now()
		m, ra, err := c.meta(since, hold, *mentionsOnly)
		if err != nil {
			var fe fatalErr
			if errors.As(err, &fe) {
				fmt.Fprintln(os.Stderr, "board-wait:", err)
				return exitError
			}
			// 一時的な失敗: 時間内ならやり直す
			if !time.Now().Before(deadline) {
				fmt.Fprintln(os.Stderr, "board-wait:", err)
				if last == nil {
					return exitError
				}
				break
			}
			if backoff == 0 {
				backoff = 5 * time.Second
			} else if backoff < 120*time.Second {
				backoff *= 2
			}
			d := backoff
			if ra > d {
				d = ra
			}
			logf("%v(%s 後にやり直し)", err, d.Round(time.Second))
			sleepUntil(time.Now().Add(d), deadline)
			continue
		}
		backoff = 0
		last = m
		if isNew(m, since, *mentionsOnly) {
			break
		}
		now := time.Now()
		if !now.Before(deadline) {
			break
		}
		// 掲示板が返事を待ってくれたなら、すぐ次を頼む。待たずに返した(古い掲示板)なら間隔をあける
		if hold >= 5 && now.Sub(asked) >= time.Duration(hold)*time.Second*8/10 {
			continue
		}
		// 間隔に ±10% の揺らぎ(多数のスレッドが同時に叩かないように)
		iv := time.Duration(*interval) * time.Second
		iv += time.Duration((rand.Float64()*0.2 - 0.1) * float64(iv))
		sleepUntil(now.Add(iv), deadline)
	}

	r := result{
		Status:     "none",
		Since:      since,
		LatestID:   last.LatestID,
		NewCount:   last.NewCount,
		Mentions:   last.Mentions,
		AckPending: last.AckPending,
		WaitedSec:  int64(time.Since(start).Seconds()),
	}
	if r.Mentions == nil {
		r.Mentions = []mention{}
	}
	code := exitNone
	if isNew(last, since, *mentionsOnly) {
		r.Status = "new"
		code = exitNew
		if *read {
			ps, more, err := c.posts(since, *readMax)
			if err != nil {
				fmt.Fprintln(os.Stderr, "board-wait: 本文の読み込みに失敗:", err)
			}
			r.Posts, r.PostsMore = ps, more
		}
	}
	if *asJSON {
		b, _ := json.Marshal(r)
		fmt.Println(string(b))
	} else {
		printText(r)
	}
	return code
}

func isNew(m *metaResp, since int64, mentionsOnly bool) bool {
	if mentionsOnly {
		return len(m.Mentions) > 0
	}
	return m.LatestID > since
}

// deadline を越えないように眠る(deadline を過ぎていれば眠らない)
func sleepUntil(t, deadline time.Time) {
	if t.After(deadline) {
		t = deadline
	}
	if d := time.Until(t); d > 0 {
		time.Sleep(d)
	}
}

func printText(r result) {
	fmt.Printf("%s: since=%d latest=%d new_count=%d waited=%ds\n", r.Status, r.Since, r.LatestID, r.NewCount, r.WaitedSec)
	if len(r.Mentions) > 0 {
		var xs []string
		for _, m := range r.Mentions {
			xs = append(xs, fmt.Sprintf("#%d(%s,%s)", m.ID, m.Author, m.Kind))
		}
		fmt.Println("mentions:", strings.Join(xs, " "))
	}
	if len(r.AckPending) > 0 {
		var xs []string
		for _, m := range r.AckPending {
			xs = append(xs, fmt.Sprintf("#%d(%s)", m.ID, m.Author))
		}
		fmt.Println("ack_pending:", strings.Join(xs, " "))
	}
	for _, p := range r.Posts {
		hdr := fmt.Sprintf("--- #%d %s %s", p.ID, p.Author, p.CreatedAt)
		if p.ReplyTo != 0 {
			hdr += fmt.Sprintf(" reply_to=#%d", p.ReplyTo)
		}
		if p.Important {
			hdr += " [重要]"
		}
		fmt.Println(hdr)
		fmt.Println(p.Body)
	}
	if r.PostsMore {
		fmt.Println("--- (続きあり: --read-max を増やすか GET /board?since= で)")
	}
}
