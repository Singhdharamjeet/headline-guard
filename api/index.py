import os
import sys
from functools import lru_cache
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))

import joblib
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from ml.headline_model import HeadLineModel
from fact_check import fact_check_headline

app = FastAPI(title="Headline Checker")

@lru_cache(maxsize=None)
def load(name : str):
    """Load a saved model once and keep it in memory. Returns None if the file doesn't exist."""
    path = HERE / "models" / f"{name}.joblib"
    return joblib.load(path) if path.exists() else None

class PredictIn(BaseModel):
    headline: str = Field(min_length=3, max_length=300)

def run(name: str, yes_label: str, no_label: str, text: str):
    model = load(name)
    if model is None:
        return None
    score = float(model.predict_proba([text])[0])
    return {
        "score":  round(score, 3),
        "label": yes_label if score >= 0.5 else  no_label,
        "words": model.explain(text)
    }

@app.get("/api/health")
def health():
    return {"ok": True}

@app.post("/api/predict")
def predict(body: PredictIn):
    text = body.headline.strip()
    if len(text)<3:
        raise HTTPException(status_code=422, detail = "Headline too short")
    return{
        "clickbait": run("clickbait", "clickbait", "normal", text),
        "fake": run("fakenews", "suspicious", "no strong signals", text),
    }


@app.post("/api/fact-check")
def fact_check(body: PredictIn):
    text = body.headline.strip()
    if len(text) < 3:
        raise HTTPException(status_code=422, detail="Headline too short")
    return fact_check_headline(text)

class FeedbackIn(BaseModel):
    headline: str = Field(max_length=300)
    clickbait_score : float | None = None
    fake_score: float | None = None
    correct: bool


@app.post("/api/feedback")
def feedback(f: FeedbackIn):
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise HTTPException(status_code=503, detail="Database not configured")
    import psycopg

    try:
        with psycopg.connect(url, connect_timeout=5) as conn:
            conn.execute(
                """
                create table if not exists feedback (
                    id serial primary key,
                    headline text not null,
                    clickbait_score real,
                    fake_score real,
                    correct boolean not null,
                    created_at timestamptz default now()
                )
                """
            )
            conn.execute(
                "insert into feedback (headline, clickbait_score, fake_score, correct) "
                "values (%s, %s, %s, %s)",
                (f.headline.strip(), f.clickbait_score, f.fake_score, f.correct),
            )
    except Exception:
        raise HTTPException(status_code=503, detail="Could not save feedback")
    return {"ok": True}