import sys
import pandas as pd

src = sys.argv[1]
df = pd.read_csv(src)
print("Columns Found:", list(df.columns))

text_col = next((c for c in df.columns if c.lower() in ("headline", "title", "text")), None)
label_col = next((c for c in df.columns if c.lower() in ("clickbait", "label", "class")), None)
if text_col is None or label_col is None:
    sys.exit("Could not find the headline/label columns. Edit text_col and label_col above.")

y = df[label_col]
if y.dtype == object:
    y = (y.astype(str).str.strip().str.lower()
         .map({"clickbait": 1, "1": 1, "true":1,
               "news": 0, "non-clickbait": 0, "non_clickbait": 0, "0": 0, "false": 0 }))

out = pd.DataFrame({"headline": df[text_col].astype(str).str.strip(), "label": y})
out = out.dropna()
out["label"]= out["label"].astype(int)
out = out[out["headline"].str.len() >=5]
out = out.drop_duplicates("headline")

out.to_csv("training/data/clickbait.csv", index = False)
print("\n Saved", len(out), "rows to training/data/clickbait.csv")
print(out["label"].value_counts())
print(out.sample(8, random_state=1).to_string())