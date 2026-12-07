import pytest

from alembic import command
from alembic.config import Config

from tests.conftest import ROOT_DIR, require_test_database


@pytest.mark.parametrize("name", ["annodock", "auth_test", None])
def test_cleanup_requires_annodock_test(name):
    with pytest.raises(RuntimeError, match="annodock_test"):
        require_test_database(name)


def test_migration_checks_the_connected_database():
    config = Config(str(ROOT_DIR / "backend" / "alembic.ini"))
    config.attributes["expected_database"] = "deliberate-mismatch"
    with pytest.raises(RuntimeError, match="Refusing to migrate"):
        command.upgrade(config, "head")
