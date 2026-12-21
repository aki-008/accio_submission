from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, status
from sqlalchemy.orm import Session

from app import crud, models, schemas
from app.database import Base, engine, get_db

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Create tables on startup. Use Alembic migrations in production.
    Base.metadata.create_all(bind=engine)
    yield


app = FastAPI(
    title="Sample CRUD API",
    description="A minimal CRUD API built with FastAPI, SQLAlchemy and SQLite.",
    version="1.0.0",
    lifespan=lifespan,
)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post(
    "/items",
    response_model=schemas.ItemRead,
    status_code=status.HTTP_201_CREATED,
    tags=["items"],
)
def create_item(
    item: schemas.ItemCreate, db: Session = Depends(get_db)
) -> models.Item:
    return crud.create_item(db, item)


@app.get("/items", response_model=list[schemas.ItemRead], tags=["items"])
def list_items(
    skip: int = 0, limit: int = 100, db: Session = Depends(get_db)
) -> list[models.Item]:
    return crud.get_items(db, skip=skip, limit=limit)


@app.get("/items/{item_id}", response_model=schemas.ItemRead, tags=["items"])
def read_item(item_id: int, db: Session = Depends(get_db)) -> models.Item:
    db_item = crud.get_item(db, item_id)
    if db_item is None:
        raise HTTPException(status_code=404, detail="Item not found")
    return db_item


@app.patch("/items/{item_id}", response_model=schemas.ItemRead, tags=["items"])
def update_item(
    item_id: int, item: schemas.ItemUpdate, db: Session = Depends(get_db)
) -> models.Item:
    db_item = crud.get_item(db, item_id)
    if db_item is None:
        raise HTTPException(status_code=404, detail="Item not found")
    return crud.update_item(db, db_item, item)


@app.delete(
    "/items/{item_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["items"]
)
def delete_item(item_id: int, db: Session = Depends(get_db)) -> None:
    db_item = crud.get_item(db, item_id)
    if db_item is None:
        raise HTTPException(status_code=404, detail="Item not found")
    crud.delete_item(db, db_item)
