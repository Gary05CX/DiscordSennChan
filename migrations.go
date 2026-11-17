// Package assets exposes the embedded database migrations.
package assets

import "embed"

//go:embed sql/migrations/*.sql sql/duckdb/*.sql
var Migrations embed.FS
