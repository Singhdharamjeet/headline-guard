import sys

import joblib

sys.path.insert(0, "api")
from ml.headline_model import HeadLineModel 

model = joblib.load("api/models/fakenews.joblib")

tests = [
    "RBI keeps repo rate unchanged at policy meeting",
    "Supreme Court upholds ruling in land dispute case",
    "Government announces new highway project in Uttar Pradesh",
    "BREAKING: Shocking video EXPOSES what they don't want you to see",
    "WATCH: Minister caught on camera in massive cover-up",
    "Parliament passes budget after lengthy debate",
]

for t in tests:
    p = model.predict_proba([t])[0]
    print(f"{p:.2f}  {t}")
    print("      signals:", [w["word"] for w in model.explain(t)])