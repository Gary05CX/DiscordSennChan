//go:build !postgresonly

package bot

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	duckdb "github.com/duckdb/duckdb-go/v2"
)

const duckDBEnabled = true

func openDuck(path string) (*sql.DB, error) {
	if strings.ContainsRune(path, '?') {
		return nil, errors.New("DuckDB path cannot contain '?'")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	// The driver passes the raw DSN filename to DuckDB. Keep spaces,
	// Unicode and Windows drive letters intact and configure the connection
	// without appending URL parameters to the file path.
	connector, err := duckdb.NewConnector(filepath.ToSlash(path), func(conn driver.ExecerContext) error {
		_, err := conn.ExecContext(context.Background(), "SET threads=2; SET autoinstall_known_extensions=false", nil)
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("open DuckDB: %w", err)
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	return db, nil
}
