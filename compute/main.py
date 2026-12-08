from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from tensile import analyse

app = FastAPI(title="Materials compute service")


class Curve(BaseModel):
    strain: list[float] = Field(max_length=200_000)
    stress: list[float] = Field(max_length=200_000)


@app.post("/tensile")
def tensile(curve: Curve):
    try:
        return analyse(curve.strain, curve.stress)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
