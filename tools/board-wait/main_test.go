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
