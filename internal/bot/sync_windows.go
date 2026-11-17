package bot

// The journal file is flushed before the rename. Windows does not expose a
// supported directory fsync through os.File.
func syncDirectory(string) error { return nil }
