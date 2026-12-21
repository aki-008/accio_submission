import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base, get_db
from app.main import app

# In-memory SQLite shared across connections for the duration of the test run.
test_engine = create_engine(
    "sqlite://",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(
    bind=test_engine, autoflush=False, expire_on_commit=False
)


@pytest.fixture(autouse=True)
def setup_database():
    Base.metadata.create_all(bind=test_engine)
    yield
    Base.metadata.drop_all(bind=test_engine)


@pytest.fixture
def client():
    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def test_health(client):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_create_item(client):
    response = client.post(
        "/items", json={"name": "Keyboard", "description": "Mechanical", "price": 79.9}
    )
    assert response.status_code == 201
    data = response.json()
    assert data["id"] == 1
    assert data["name"] == "Keyboard"
    assert data["price"] == 79.9
    assert "created_at" in data


def test_create_item_validation(client):
    response = client.post("/items", json={"name": "", "price": -1})
    assert response.status_code == 422


def test_list_items(client):
    for name in ("Keyboard", "Mouse"):
        client.post("/items", json={"name": name})

    response = client.get("/items")
    assert response.status_code == 200
    assert [item["name"] for item in response.json()] == ["Keyboard", "Mouse"]


def test_list_items_pagination(client):
    for name in ("A", "B", "C"):
        client.post("/items", json={"name": name})

    response = client.get("/items", params={"skip": 1, "limit": 1})
    assert response.status_code == 200
    assert [item["name"] for item in response.json()] == ["B"]


def test_read_item(client):
    created = client.post("/items", json={"name": "Monitor"}).json()

    response = client.get(f"/items/{created['id']}")
    assert response.status_code == 200
    assert response.json()["name"] == "Monitor"


def test_read_item_not_found(client):
    response = client.get("/items/999")
    assert response.status_code == 404
    assert response.json()["detail"] == "Item not found"


def test_update_item(client):
    created = client.post(
        "/items", json={"name": "Monitor", "price": 100}
    ).json()

    response = client.patch(f"/items/{created['id']}", json={"price": 150})
    assert response.status_code == 200
    data = response.json()
    assert data["price"] == 150
    assert data["name"] == "Monitor"  # untouched fields are preserved


def test_update_item_not_found(client):
    response = client.patch("/items/999", json={"price": 1})
    assert response.status_code == 404


def test_delete_item(client):
    created = client.post("/items", json={"name": "Monitor"}).json()

    response = client.delete(f"/items/{created['id']}")
    assert response.status_code == 204

    assert client.get(f"/items/{created['id']}").status_code == 404


def test_delete_item_not_found(client):
    response = client.delete("/items/999")
    assert response.status_code == 404
