# FastAPI + SQLite CRUD Sample

A minimal CRUD API built with [FastAPI](https://fastapi.tiangolo.com/), SQLAlchemy 2.0 and SQLite.

## Features

- Create, list, read, update (partial) and delete `items`
- Pydantic request/response validation
- SQLAlchemy ORM with SQLite file database (`app.db`)
- Automatic interactive docs at `/docs` and `/redoc`
- Test suite using an in-memory SQLite database

## Project layout

```
app/
  database.py   # engine, session factory, Base, get_db dependency
  models.py     # SQLAlchemy Item model
  schemas.py    # Pydantic schemas
  crud.py       # database operations
  main.py       # FastAPI app and routes
tests/
  test_api.py   # endpoint tests
```

## Setup

```bash
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Run

```bash
uvicorn app.main:app --reload
```

- API: http://127.0.0.1:8000
- Swagger UI: http://127.0.0.1:8000/docs
- ReDoc: http://127.0.0.1:8000/redoc

Tables are created automatically on startup (`app.db` is created in the
current directory). For production, replace `Base.metadata.create_all` with
Alembic migrations.

## Endpoints

| Method | Path          | Description           |
| ------ | ------------- | --------------------- |
| GET    | `/health`     | Health check          |
| GET    | `/items`      | List items (`skip`, `limit`) |
| POST   | `/items`      | Create an item        |
| GET    | `/items/{id}` | Get one item          |
| PATCH  | `/items/{id}` | Partially update item |
| DELETE | `/items/{id}` | Delete an item        |

## Example requests

```bash
# Create
curl -X POST http://127.0.0.1:8000/items \
  -H "Content-Type: application/json" \
  -d '{"name": "Keyboard", "description": "Mechanical", "price": 79.9}'

# List
curl http://127.0.0.1:8000/items

# Read
curl http://127.0.0.1:8000/items/1

# Update (only the fields you send are changed)
curl -X PATCH http://127.0.0.1:8000/items/1 \
  -H "Content-Type: application/json" \
  -d '{"price": 69.9}'

# Delete
curl -X DELETE http://127.0.0.1:8000/items/1
```

## Tests

```bash
pytest
```
