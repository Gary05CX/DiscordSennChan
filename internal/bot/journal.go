package bot

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gofrs/flock"
	"github.com/google/uuid"
)

var journalName = regexp.MustCompile(`^[0-9]{16}-([0-9a-f-]{36})\.json$`)

const maxSpoolBytes = 256 << 20
const reservedSpoolBytes = 16 << 20

type journalError struct {
	code  string
	cause error
}

func (e *journalError) Error() string { return e.code }
func (e *journalError) Unwrap() error { return e.cause }

type journalFile struct {
	name string
	size int64
	done chan struct{}
}
type Journal struct {
	dir              string
	lock             *flock.Flock
	apply            func(context.Context, string, Entry) error
	wake             chan struct{}
	mu               sync.Mutex
	files            []journalFile
	bytes, lastOrder int64
	drain            sync.Mutex
}

func openJournal(dir string, apply func(context.Context, string, Entry) error) (*Journal, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock := flock.New(filepath.Join(dir, ".discord-bot.lock"), flock.SetPermissions(0600))
	ok, err := lock.TryLock()
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errors.New("the spool is already in use by another Go bot or replay command")
	}
	j := &Journal{dir: dir, lock: lock, apply: apply, wake: make(chan struct{}, 1)}
	items, err := os.ReadDir(dir)
	if err != nil {
		lock.Unlock()
		return nil, err
	}
	for _, item := range items {
		name := item.Name()
		if strings.HasSuffix(name, ".tmp") && journalName.MatchString(strings.TrimSuffix(name, ".tmp")) {
			if err := os.Remove(filepath.Join(dir, name)); err != nil {
				lock.Unlock()
				return nil, err
			}
		} else if journalName.MatchString(name) {
			info, err := item.Info()
			if err != nil || !info.Mode().IsRegular() {
				lock.Unlock()
				return nil, errors.New("invalid spool entry")
			}
			j.files = append(j.files, journalFile{name: name, size: info.Size()})
			j.bytes += info.Size()
			j.lastOrder, _ = strconv.ParseInt(name[:16], 10, 64)
		}
	}
	return j, nil
}
func (j *Journal) close() error { return j.lock.Unlock() }

func (j *Journal) enqueue(e Entry, done chan struct{}) error {
	data, err := jsonBytes(e)
	if err != nil {
		return &journalError{"journal_write_failed", err}
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	limit := int64(maxSpoolBytes)
	if done == nil {
		limit -= reservedSpoolBytes
	}
	if j.bytes+int64(len(data)) > limit {
		return &journalError{"journal_full", nil}
	}
	j.lastOrder = max(time.Now().UnixMilli()*1000, j.lastOrder+1)
	if j.lastOrder > 9999999999999999 {
		return &journalError{"journal_write_failed", errors.New("spool ordering overflow")}
	}
	name := fmt.Sprintf("%016d-%s.json", j.lastOrder, uuid.NewString())
	path := filepath.Join(j.dir, name)
	if err := writeJournalFile(path, data); err != nil {
		return &journalError{"journal_write_failed", err}
	}
	j.files = append(j.files, journalFile{name: name, size: int64(len(data)), done: done})
	j.bytes += int64(len(data))
	select {
	case j.wake <- struct{}{}:
	default:
	}
	return nil
}
func writeJournalFile(path string, data []byte) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDirectory(filepath.Dir(path))
}
func (j *Journal) append(e Entry) error { return j.enqueue(e, nil) }
func (j *Journal) commit(ctx context.Context, e Entry) error {
	done := make(chan struct{})
	if err := j.enqueue(e, done); err != nil {
		return err
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (j *Journal) flush(ctx context.Context) error {
	j.drain.Lock()
	defer j.drain.Unlock()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		j.mu.Lock()
		if len(j.files) == 0 {
			j.mu.Unlock()
			return nil
		}
		f := j.files[0]
		j.mu.Unlock()
		path := filepath.Join(j.dir, f.name)
		data, err := os.ReadFile(path)
		if err != nil {
			return &journalError{"journal_read_failed", err}
		}
		var e Entry
		if err := decode(data, &e, false); err != nil {
			return &journalError{"journal_read_failed", err}
		}
		if err := j.apply(ctx, journalName.FindStringSubmatch(f.name)[1], e); err != nil {
			return err
		}
		if err := os.Remove(path); err != nil {
			return &journalError{"journal_remove_failed", err}
		}
		j.mu.Lock()
		j.files[0] = journalFile{}
		j.files = j.files[1:]
		j.bytes -= f.size
		j.mu.Unlock()
		if f.done != nil {
			close(f.done)
		}
	}
}
