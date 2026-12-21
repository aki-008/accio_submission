from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class ItemBase(BaseModel):
    name: str = Field(min_length=1, max_length=100, examples=["Keyboard"])
    description: str | None = Field(default=None, max_length=500)
    price: float = Field(default=0.0, ge=0)


class ItemCreate(ItemBase):
    pass


class ItemUpdate(BaseModel):
    """All fields optional so clients can send partial updates."""

    name: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    price: float | None = Field(default=None, ge=0)


class ItemRead(ItemBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    created_at: datetime
