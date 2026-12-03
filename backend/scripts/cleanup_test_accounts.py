"""Delete accumulated test accounts from the auth directory.

Targets QA accounts on example.com and annodock.internal only.

Safety gates — an account is deleted only when ALL hold:
  - not in KEEP_EMAILS
  - not an administrator
  - signed up more than GRACE_HOURS ago
  - has no team ownership or membership outside its own personal workspace
  - has no personal-workspace resources or accounted storage in annodock

Usage:
    .venv/bin/python scripts/cleanup_test_accounts.py [--dry-run]

Cron installs this daily; see crontab -l.
"""
from __future__ import annotations

import argparse
import asyncio
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import asyncpg

BACKEND_ROOT = Path(__file__).resolve().parents[1]
ENV_FILE = BACKEND_ROOT.parent / ".env"

KEEP_EMAILS = {
    "weave.contact.us@gmail.com",
    "epfam126@naver.com",
    "deepi.contact.us@gmail.com",
    "seedqa1@annodock.internal",
    "seedqa2@annodock.internal",
}
GRACE_HOURS = 24
SET_LOCAL_LOCK_TIMEOUT = "SET LOCAL lock_timeout = '5s'"


def _read_env(name: str) -> str:
    value = os.environ.get(name)
    if value:
        return value
    for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        if line.startswith(f"{name}="):
            return line.split("=", 1)[1].strip()
    raise SystemExit(f"{name} not configured")


def _dsn(url: str) -> str:
    return url.replace("postgresql+asyncpg://", "postgresql://", 1)


async def _cleanup_account(auth, app, user_id: int, email: str, cutoff: datetime, dry_run: bool) -> bool:
    async with app.transaction():
        await app.execute(SET_LOCAL_LOCK_TIMEOUT)
        # Team membership can be inserted even when the user has no personal workspace to lock.
        await app.execute(
            "LOCK TABLE workspaces, workspace_members, workspace_invites, workspace_storage "
            "IN SHARE ROW EXCLUSIVE MODE"
        )
        owns = await app.fetchval(
            """
            WITH personal_workspaces AS (
                SELECT id FROM workspaces
                WHERE kind = 'personal' AND created_by = $1
            )
            SELECT EXISTS (
                SELECT 1 FROM admin_users WHERE user_id = $1
            ) OR EXISTS (
                SELECT 1 FROM workspaces WHERE kind = 'team' AND created_by = $1
            ) OR EXISTS (
                SELECT 1 FROM workspace_members
                WHERE user_id = $1 AND workspace_id NOT IN (SELECT id FROM personal_workspaces)
            ) OR EXISTS (
                SELECT 1 FROM workspace_members
                WHERE user_id <> $1 AND workspace_id IN (SELECT id FROM personal_workspaces)
            ) OR EXISTS (
                SELECT 1 FROM workspace_invites
                WHERE created_by <> $1 AND workspace_id IN (SELECT id FROM personal_workspaces)
            ) OR EXISTS (
                SELECT 1 FROM projects
                WHERE workspace_id IN (SELECT id FROM personal_workspaces)
            ) OR EXISTS (
                SELECT 1 FROM datasets
                WHERE workspace_id IN (SELECT id FROM personal_workspaces)
            ) OR EXISTS (
                SELECT 1 FROM training_runs
                WHERE workspace_id IN (SELECT id FROM personal_workspaces)
            ) OR EXISTS (
                SELECT 1 FROM media_objects
                WHERE workspace_id IN (SELECT id FROM personal_workspaces)
            ) OR EXISTS (
                SELECT 1 FROM workspace_storage
                WHERE workspace_id IN (SELECT id FROM personal_workspaces)
                  AND bytes_used > 0
            )
            """,
            user_id,
        )
        if owns:
            return False

        async with auth.transaction():
            await auth.execute(SET_LOCAL_LOCK_TIMEOUT)
            # The address may have changed since the initial candidate scan.
            if not await auth.fetchval(
                "SELECT id FROM users WHERE id = $1 AND email = $2 AND created_at < $3 FOR UPDATE",
                user_id, email, cutoff,
            ):
                return False
            if dry_run:
                return True
            await app.execute("DELETE FROM workspaces WHERE kind = 'personal' AND created_by = $1", user_id)
            for table in (
                "refresh_tokens",
                "password_resets",
                "oauth_codes",
                "auth_identities",
                "email_verifications",
            ):
                await auth.execute(
                    f"DELETE FROM {table} WHERE user_id = $1", user_id
                )
            await auth.execute("DELETE FROM users WHERE id = $1", user_id)
    return True


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    auth = await asyncpg.connect(_dsn(_read_env("AUTH_DATABASE_URL")))
    app = await asyncpg.connect(_dsn(_read_env("DATABASE_URL")))
    try:
        cutoff = datetime.now(timezone.utc) - timedelta(hours=GRACE_HOURS)
        rows = await auth.fetch(
            "SELECT id, email, created_at FROM users"
            " WHERE email IS NOT NULL AND created_at < $1 ORDER BY id",
            cutoff,
        )
        candidates = [
            row
            for row in rows
            if row["email"].lower() not in KEEP_EMAILS
            and row["email"].lower().endswith(("@example.com", "@annodock.internal"))
        ]
        deleted = 0
        for row in candidates:
            user_id = row["id"]
            try:
                eligible = await _cleanup_account(auth, app, user_id, row["email"], cutoff, args.dry_run)
            except (asyncpg.LockNotAvailableError, asyncpg.DeadlockDetectedError):
                print(f"skip {row['email']} (id={user_id}) (lock busy)")
                continue
            if not eligible:
                print(f"skip {row['email']} (id={user_id})")
                continue
            action = "would delete" if args.dry_run else "deleted"
            print(f"{action} {row['email']} (id={user_id})")
            deleted += 1
        print(f"{'candidates' if args.dry_run else 'deleted'}: {deleted}")
    finally:
        await auth.close()
        await app.close()


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
