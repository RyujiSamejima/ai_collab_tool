package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
)

func serve(t *testing.T, latest *atomic.Int64, status int) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tkn" {
			w.WriteHeader(401)
			return
		}
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		switch r.URL.Path {
		case "/board/meta":
			fmt.Fprintf(w, `{"latest_id":%d,"new_count":0,"mentions":[]}`, latest.Load())
		case "/board":
			fmt.Fprintf(w, `{"posts":[{"id":%d,"author":"x","created_at":"t","body":"hi","mentions":[]}],"latest_id":%d,"has_more":false}`, latest.Load(), latest.Load())
		}
	}))
}

func env(t *testing.T, url, tok string) {
	t.Setenv("BOARD_URL", url)
	t.Setenv("BOARD_TOKEN", tok)
	os.Stdout, _ = os.Open(os.DevNull)
}

func TestExitCodes(t *testing.T) {
	var latest atomic.Int64
	latest.Store(10)
	s := serve(t, &latest, 0)
	defer s.Close()
	env(t, s.URL, "tkn")
	if c := run([]string{"9"}); c != exitNew {
		t.Fatalf("new: %d", c)
	}
	if c := run([]string{"--read", "#9"}); c != exitNew {
		t.Fatalf("read: %d", c)
	}
	if c := run([]string{"10"}); c != exitNone {
		t.Fatalf("none: %d", c)
	}
	if c := run([]string{"10", "--mentions", "--json"}); c != exitNone {
		t.Fatalf("mentions: %d", c)
	}
	if c := run([]string{}); c != exitError {
		t.Fatalf("usage: %d", c)
	}
	if c := run([]string{"abc"}); c != exitError {
		t.Fatalf("bad arg: %d", c)
	}
	env(t, s.URL, "bad")
	if c := run([]string{"1"}); c != exitError {
		t.Fatalf("401: %d", c)
	}
}

func TestServerErrorWithoutWait(t *testing.T) {
	var latest atomic.Int64
	s := serve(t, &latest, 503)
	defer s.Close()
	env(t, s.URL, "tkn")
	if c := run([]string{"-q", "1"}); c != exitError {
		t.Fatalf("503: %d", c)
	}
}

// 待つ時は、掲示板に渡す秒数・自分宛てだけの印・会話の番号を付ける。
func TestHoldQuery(t *testing.T) {
	var q string
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q = r.URL.RawQuery
		fmt.Fprint(w, `{"latest_id":10,"mentions":[]}`)
	}))
	defer s.Close()
	c := &client{base: s.URL, token: "tkn", http: http.DefaultClient, session: "cse_01ABCDEFGHIJKLMNOP"}
	for _, x := range []struct {
		hold int
		want string
	}{{0, "since=10"}, {7, "as=cse_01ABCDEFGHIJKLMNOP&for=mentions&since=10&wait=7"}} {
		if _, _, err := c.meta(10, x.hold, true); err != nil {
			t.Fatal(err)
		}
		if q != x.want {
			t.Fatalf("query %q, want %q", q, x.want)
		}
	}
}
