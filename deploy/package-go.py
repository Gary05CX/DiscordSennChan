#!/usr/bin/env python3
"""Package this bot's files with its prebuilt Go binary."""

import argparse
import hashlib
from pathlib import Path
import re
import zipfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--target", required=True, choices=[
        "linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64", "windows-amd64",
    ])
    parser.add_argument("--kind", choices=["duckdb", "postgres"], required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", args.version):
        parser.error("invalid version")
    root = Path(__file__).resolve().parent.parent
    profile = (root / "bot-profile").read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[a-z][a-z0-9]*", profile):
        parser.error("invalid bot-profile")
    package = f"discord{profile}-{args.version}-{args.target}-{args.kind}"
    args.output.mkdir(parents=True, exist_ok=True)
    archive = args.output / f"{package}.zip"
    binary_name = "discord-bot.exe" if args.target.startswith("windows-") else "discord-bot"
    included = [
        "bot-profile", "config.example.json", ".env.example", "systemPrompt.md",
        "system18Prompt.md", "filterSystemPrompt.md", "README.md",
        "docs/configuration.md", "docs/ubuntu.md",
        "deploy/systemd.service",
    ]
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as release:
        release.write(args.binary, f"{package}/bin/{binary_name}")
        for name in included:
            release.write(root / name, f"{package}/{name}")
        release.write(root / "deploy/postgres-preflight.sql", f"{package}/sql/postgres-preflight.sql")
        release.write(root / "docs/database-versions.md", f"{package}/docs/database-versions.md")
        for backend in ("migrations", "duckdb"):
            for sql in sorted((root / "sql" / backend).glob("*.sql")):
                release.write(sql, f"{package}/sql/{backend}/{sql.name}")
    digest = hashlib.sha256()
    with archive.open("rb") as data:
        while block := data.read(1024 * 1024):
            digest.update(block)
    archive.with_suffix(".zip.sha256").write_text(f"{digest.hexdigest()}  {archive.name}\n", encoding="ascii")


if __name__ == "__main__":
    main()
