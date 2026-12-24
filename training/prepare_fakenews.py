import argparse
import sys

import pandas as pd

ap = argparse.ArgumentParser()
ap.add_argument("--csv", required=True)
ap.add_argument("--text-col")
ap.add_argument("--label-col")
ap.add_argument("--fake-values")  
ap.add_argument("--real-values")   
ap.add_argument("--out", default="training/data/fakenews.csv")
a = ap.parse_args()


def read_any(path):
    with open(path, "rb") as f:
        head = f.read(4)
    if head[:2] in (b"\xff\xfe", b"\xfe\xff"):
        encodings = ["utf-16"]
    else:
        encodings = ["utf-8-sig", "cp1252", "latin-1"]
    for enc in encodings:
        try:
            df = pd.read_csv(path, encoding=enc, sep=None, engine="python")
            print(f"Read file using encoding: {enc}")
            return df
        except Exception as e:
            print(f"{enc} failed: {str(e)[:80]}")
    sys.exit("Could not read the file. It may be damaged or not a CSV. Try downloading it again.")


df = read_any(a.csv)
if df.empty or df.shape[1] < 2:
    sys.exit("The file looks empty or is not a real CSV (bad download?). Download it again.")

print("\nColumns:", list(df.columns))
print(df.head(5).to_string())

if not (a.text_col and a.label_col and a.fake_values and a.real_values):
    print("\nINSPECT MODE. Rerun with --text-col --label-col --fake-values --real-values")
    for c in df.columns:
        if df[c].nunique() <= 12 or any(k in c.lower() for k in ("label", "class", "target", "fake", "real")):
            print(f"Possible label column '{c}':", df[c].astype(str).value_counts().head(12).to_dict())
    sys.exit(0)

for c in (a.text_col, a.label_col):
    if c not in df.columns:
        sys.exit(f"Column '{c}' not found. Available: {list(df.columns)}")

fake = {v.strip().lower() for v in a.fake_values.split(",")}
real = {v.strip().lower() for v in a.real_values.split(",")}

lab = df[a.label_col].astype(str).str.strip().str.lower()
unknown = set(lab.unique()) - fake - real
if unknown:
    sys.exit(f"Label values not in --fake-values or --real-values: {sorted(unknown)}")

out = pd.DataFrame({
    "headline": df[a.text_col].astype(str).str.strip(),
    "label": lab.isin(fake).astype(int),
})
out = out[out["headline"].str.len() >= 8].drop_duplicates("headline")
out.to_csv(a.out, index=False)

print(f"\nSaved {len(out)} rows to {a.out}")
print(out["label"].value_counts())
print(out.sample(min(10, len(out)), random_state=1).to_string())