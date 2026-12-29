package channelpace_test

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"

	"github.com/nwverse/persona/server/internal/assistant/channelpace"
	"github.com/nwverse/persona/server/internal/assistant/channelroute"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/channel"
	"github.com/nwverse/persona/server/internal/proto"
)

type receiptBook struct {
	sync.Mutex
	receipts   channelpace.WorkReceipts
	open       bool
	generation uint64
}

func (b *receiptBook) PluginView(_ context.Context, id string) (channel.View, bool, error) {
	return channel.View{ID: id, Kind: channel.KindIM, Capabilities: channel.Capabilities{MaxText: 64}}, true, nil
}
func (b *receiptBook) GenerationLocked(string) uint64            { return b.generation }
func (b *receiptBook) WorkBookLocked() *channelpace.WorkReceipts { return &b.receipts }
func (*receiptBook) SaveStateLocked(context.Context) error       { return nil }
func (b *receiptBook) WorkPending(_ context.Context, session string) bool {
	return session == "parent" && b.open
}

func TestSupervisedChannelReceipts(t *testing.T) {
	ctx := t.Context()
	book := &receiptBook{open: true}
	anchors := channelroute.Anchors{}.With("host", "parent", assistantwire.ChannelAnchor{Contribution: "example", ReplyTo: "request", Sequence: 1})
	sends, settles := 0, 0
	call := func(_ context.Context, method string, params, out any) error {
		switch method {
		case assistantwire.ChannelsSend:
			p := params.(map[string]any)
			if p["work_pending"] != true || p["reply_to"] != "request" || p["kind"] != channel.OutAnswer {
				t.Fatalf("send: %+v", p)
			}
			sends++
			out.(*channel.SendResult).WorkReceipt = "opaque"
		case assistantwire.ChannelsSettle:
			p := params.(map[string]string)
			if len(p) != 2 || p["work_receipt"] != "opaque" || p["channel"] != "example" || book.open {
				t.Fatalf("settle: %+v", p)
			}
			settles++
			if settles == 1 {
				return errors.New("temporarily unavailable")
			}
		default:
			t.Fatal(method)
		}
		return nil
	}
	send := func(id string, reply channel.SendParams, local string, current func() bool) error {
		if local != "" {
			t.Fatal("unexpected local file access")
		}
		return channelpace.SendPieces(ctx, book, call, id, reply, "parent", proto.ToneCardRef{}, nil, current, nil)
	}
	_, err := channelpace.SendChannelReply(anchors, "host", "parent", false, json.RawMessage(`{"text":"Started"}`),
		func(string, string, string, assistantwire.ChannelAnchor) bool { return true }, send, func(string, string) {})
	if err != nil {
		t.Fatal(err)
	}
	run := &channel.Run{ID: "run", SessionID: "parent", Channel: "example", ReplyTo: "request"}
	if err := channelpace.AnswerSink(ctx, "example", run, "Progress", "", 0, false, nil, channelpace.Progress{},
		func(_ context.Context, reply channel.SendParams, local string, _ proto.ToneCardRef, _ func(map[string]any) bool) error {
			return send("example", reply, local, nil)
		}, t.Logf); err != nil {
		t.Fatal(err)
	}
	channelpace.SettleWork(ctx, book, call)
	if len(book.receipts) != 1 || sends != 2 || settles != 0 {
		t.Fatalf("pending=%d sends=%d settlements=%d", len(book.receipts), sends, settles)
	}
	raw, err := json.Marshal(book.receipts)
	if err != nil {
		t.Fatal(err)
	}
	book = &receiptBook{}
	if err := json.Unmarshal(raw, &book.receipts); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		channelpace.SettleWork(ctx, book, call)
	}
	if len(book.receipts) != 0 || settles != 2 || sends != 2 {
		t.Fatalf("pending=%d sends=%d settlements=%d", len(book.receipts), sends, settles)
	}
}

func TestWorkReceiptsRespectBindingAndLegacyChannels(t *testing.T) {
	for _, tc := range []string{"unbound", "legacy", "ordinary", "stale anchor"} {
		t.Run(tc, func(t *testing.T) {
			b := &receiptBook{open: tc != "ordinary"}
			calls := 0
			call := func(_ context.Context, method string, params, out any) error {
				calls++
				if method != assistantwire.ChannelsSend {
					t.Fatal(method)
				}
				if tc == "ordinary" && params.(map[string]any)["work_pending"] != nil {
					t.Fatal("plain answer marked pending")
				}
				if tc == "unbound" {
					b.generation++
					out.(*channel.SendResult).WorkReceipt = "stale"
				}
				return nil
			}
			err := channelpace.SendPieces(t.Context(), b, call, "example", channel.SendParams{Text: "Update", ReplyTo: "msg", Kind: channel.OutAnswer}, "parent", proto.ToneCardRef{}, nil, func() bool { return tc != "stale anchor" }, nil)
			if tc == "stale anchor" {
				if !errors.Is(err, channelpace.ErrAdmissionChanged) || calls != 0 {
					t.Fatalf("stale anchor: %v, calls=%d", err, calls)
				}
			} else if err != nil || calls != 1 {
				t.Fatalf("%v, calls=%d", err, calls)
			}
			if len(b.receipts) != 0 {
				t.Fatal("unexpected receipt")
			}
		})
	}
}
