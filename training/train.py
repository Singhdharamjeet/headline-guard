import  sys, argparse, os
import joblib
import pandas as pd
from sklearn.model_selection import train_test_split
from sklearn.metrics import classification_report, confusion_matrix, roc_auc_score

sys.path.insert(0, "api")
from ml.headline_model import HeadLineModel

ap = argparse.ArgumentParser()
ap.add_argument("--csv", required=True)
ap.add_argument("--name", required=True)
a = ap.parse_args()

df = pd.read_csv(a.csv).dropna(subset=["headline", "label"]).drop_duplicates("headline")
df["headline"] = df["headline"].astype(str)
df["label"] = df["label"].astype(int)

train_df, test_df = train_test_split(
    df, test_size=0.2, stratify= df["label"], random_state=42
)
print(f"Training on {len(train_df)} rows, testing on {len(test_df)} rows")

model = HeadLineModel().fit(train_df["headline"], train_df["label"])

proba = model.predict_proba(test_df["headline"])
pred = (proba >=0.5).astype(int)

print(classification_report(test_df["label"], pred, target_names=["class 0", "class 1"]))
print("Confusion matrix [[TN FP], [FN TP]]:")
print(confusion_matrix(test_df["label"], pred))
print("ROC-AUC:", round(roc_auc_score(test_df["label"], proba),4))

os.makedirs("api/models", exist_ok=True)
path = f"api/models/{a.name}.joblib"
joblib.dump(model, path, compress=3)
print(f"Saved {path} ({os.path.getsize(path) / 1e6:.1f} MB)")