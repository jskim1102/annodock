import sys
from unittest.mock import AsyncMock, Mock

import asyncpg
import pytest
import pytest_asyncio

from scripts import cleanup_test_accounts as cleanup
from tests.conftest import TEST_DATABASE_URL


@pytest_asyncio.fixture
async def cleanup_dbs(monkeypatch):
    monkeypatch.setenv("AUTH_DATABASE_URL", TEST_DATABASE_URL)
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE_URL)
    monkeypatch.setattr(sys, "argv", ["cleanup_test_accounts.py"])
    url = cleanup._dsn(TEST_DATABASE_URL)
    auth = await asyncpg.connect(url, server_settings={"search_path": "pg_temp"})
    app = await asyncpg.connect(url, server_settings={"search_path": "pg_temp"})
    try:
        await auth.execute("""
            CREATE TEMP TABLE users (
                id bigint PRIMARY KEY, email text,
                created_at timestamptz DEFAULT now() - interval '2 days'
            );
            INSERT INTO users (id, email) VALUES
                (1, 'seedqa1@annodock.internal'), (2, 'seedqa2@annodock.internal'),
                (3, 'signup@annodock.internal'), (4, 'kim-1102@gmail.com'),
                (5, 'labeler@example.com'), (6, 'creator@example.com'),
                (7, 'storage@example.com'), (8, 'project@example.com'),
                (9, 'shared@example.com'), (10, 'invites@example.com');
        """)
        for table in ("auth_identities", "email_verifications", "oauth_codes",
                      "password_resets", "refresh_tokens"):
            await auth.execute(f"""
                CREATE TEMP TABLE {table} (user_id bigint REFERENCES users(id) ON DELETE NO ACTION);
                INSERT INTO {table} VALUES (3);
            """)
        await app.execute("""
            CREATE TEMP TABLE admin_users (user_id bigint PRIMARY KEY);
            CREATE TEMP TABLE workspaces (id bigint PRIMARY KEY, kind text, created_by bigint);
            CREATE TEMP TABLE workspace_members (
                workspace_id bigint REFERENCES workspaces(id) ON DELETE CASCADE, user_id bigint
            );
            CREATE TEMP TABLE workspace_invites (
                workspace_id bigint REFERENCES workspaces(id) ON DELETE CASCADE, created_by bigint
            );
            CREATE TEMP TABLE workspace_storage (
                workspace_id bigint REFERENCES workspaces(id) ON DELETE CASCADE, bytes_used bigint
            );
            INSERT INTO workspaces VALUES (103, 'personal', 3), (105, 'personal', 5),
                (200, 'team', 6), (107, 'personal', 7), (108, 'personal', 8),
                (109, 'personal', 9), (110, 'personal', 10);
            INSERT INTO workspace_members VALUES (103, 3), (105, 5), (200, 5), (109, 4);
            INSERT INTO workspace_invites VALUES (110, 4);
            INSERT INTO workspace_storage VALUES (103, 0), (107, 1);
        """)
        for table in ("projects", "datasets", "training_runs", "media_objects"):
            await app.execute(f"""
                CREATE TEMP TABLE {table} (workspace_id bigint REFERENCES workspaces(id) ON DELETE RESTRICT)
            """)
        await app.execute("INSERT INTO projects VALUES (200), (108)")

        # Keep both sessions open so the test can inspect their temporary tables.
        sessions = [Mock(wraps=db, close=AsyncMock()) for db in (auth, app)]
        monkeypatch.setattr(asyncpg, "connect", AsyncMock(side_effect=sessions))
        yield auth, app
    finally:
        await auth.close()
        await app.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["delete", "dry-run", "auth-failure", "app-failure"])
async def test_cleanup_removes_only_unused_test_accounts(monkeypatch, cleanup_dbs, mode):
    auth, app = cleanup_dbs
    if mode == "dry-run":
        monkeypatch.setattr(sys, "argv", ["cleanup_test_accounts.py", "--dry-run"])
    if mode == "auth-failure":
        await auth.execute("""
            CREATE TEMP TABLE blocker (user_id bigint REFERENCES users(id));
            INSERT INTO blocker VALUES (3);
        """)
    if mode == "app-failure":
        await app.execute("""
            CREATE TEMP TABLE blocker (workspace_id bigint REFERENCES workspaces(id));
            INSERT INTO blocker VALUES (103);
        """)
    if mode in ("auth-failure", "app-failure"):
        with pytest.raises(asyncpg.ForeignKeyViolationError):
            await cleanup.main()
    else:
        await cleanup.main()

    ids = [row["id"] for row in await auth.fetch("SELECT id FROM users ORDER BY id")]
    workspaces = [row["id"] for row in await app.fetch("SELECT id FROM workspaces ORDER BY id")]
    if mode == "delete":
        assert ids == [1, 2, 4, 5, 6, 7, 8, 9, 10]
        assert workspaces == [105, 107, 108, 109, 110, 200]
        assert not await app.fetchval("SELECT count(*) FROM workspace_members WHERE user_id = 3")
    else:
        assert ids == list(range(1, 11))
        assert workspaces == [103, 105, 107, 108, 109, 110, 200]


@pytest.mark.asyncio
async def test_cleanup_preserves_admin_and_empty_personal_workspace(cleanup_dbs):
    auth, app = cleanup_dbs
    await auth.execute("UPDATE users SET email = 'admin@example.com' WHERE id = 3")
    await app.execute("INSERT INTO admin_users VALUES (3)")
    await cleanup.main()
    assert await auth.fetchval("SELECT email FROM users WHERE id = 3") == "admin@example.com"
    assert await app.fetchval("SELECT id FROM workspaces WHERE created_by = 3") == 103


@pytest.mark.asyncio
@pytest.mark.parametrize("contention", ["app-timeout", "auth-timeout", "auth-deadlock"])
async def test_lock_error_preserves_account_and_continues(cleanup_dbs, capsys, contention):
    auth, app = cleanup_dbs
    await auth.execute("INSERT INTO users (id, email) VALUES (11, 'next@example.com')")
    await app.execute("INSERT INTO workspaces VALUES (111, 'personal', 11)")
    if contention.startswith("auth"):
        blocked, blocker, table, row_id = auth, app, "users", 3
    else:
        blocked, blocker, table, row_id = app, auth, "workspaces", 103

    # The sessions cannot share temporary tables, but they can contend on an advisory lock.
    if contention == "auth-deadlock":
        lock_error = "RAISE deadlock_detected;"
    else:
        key = await blocker.fetchval("SELECT pg_backend_pid()")
        await blocker.execute("SELECT pg_advisory_lock($1::bigint)", key)
        lock_error = f"PERFORM pg_advisory_xact_lock({key}::bigint);"
    await blocked.execute(f"""
        SET lock_timeout = 0;
        SET statement_timeout = '10s';
        CREATE FUNCTION pg_temp.wait_on_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            {lock_error}
            RETURN OLD;
        END;
        $$;
        CREATE TRIGGER wait_on_delete BEFORE DELETE ON {table}
        FOR EACH ROW WHEN (OLD.id = {row_id}) EXECUTE FUNCTION pg_temp.wait_on_delete();
    """)
    await cleanup.main()

    assert await auth.fetchval("SELECT id FROM users WHERE id = 3") == 3
    assert await auth.fetchval("SELECT user_id FROM email_verifications WHERE user_id = 3") == 3
    assert await app.fetchval("SELECT id FROM workspaces WHERE id = 103") == 103
    assert await auth.fetchval("SELECT id FROM users WHERE id = 11") is None
    assert await app.fetchval("SELECT id FROM workspaces WHERE id = 111") is None
    assert await blocked.fetchval("SHOW lock_timeout") == "0"
    lines = capsys.readouterr().out.splitlines()
    assert "skip signup@annodock.internal (id=3) (lock busy)" in lines
    assert "deleted next@example.com (id=11)" in lines
    assert lines[-1] == "deleted: 1"
