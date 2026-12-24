import sys

import joblib
import pandas as pd
from sklearn.metrics import classification_report, confusion_matrix, roc_auc_score

sys.path.insert(0, "api")
from ml.headline_model import HeadLineModel  

model = joblib.load("api/models/fakenews.joblib")
df = pd.read_csv(sys.argv[1]).dropna()
y = df["label"].astype(int)
proba = model.predict_proba(df["headline"].astype(str))
pred = (proba >= 0.5).astype(int)

print(classification_report(y, pred, target_names=["real", "suspicious"]))
print("Confusion matrix [[TN FP], [FN TP]]:")
print(confusion_matrix(y, pred))
print("ROC-AUC:", round(roc_auc_score(y, proba), 4))