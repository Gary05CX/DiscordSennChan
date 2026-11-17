//go:build postgresonly

package bot

import (
	"database/sql"
	"errors"
)

const duckDBEnabled = false

func openDuck(string) (*sql.DB, error) {
	return nil, errors.New("this release is PostgreSQL-only; set DATABASE_DRIVER=postgres or install the DuckDB build")
}
