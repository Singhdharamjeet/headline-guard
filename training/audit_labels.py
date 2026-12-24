import pandas as pd

df = pd.read_csv("training/data/raw/IFND.csv", encoding="latin-1", sep=None, engine="python")
pd.set_option("display.max_colwidth", 100, "display.width", 250)

df["lab"] = df["Label"].astype(str).str.strip().str.lower()
print("Label counts:", df["lab"].value_counts().to_dict())

for lab in ["false", "true"]:
    subset = df[df["lab"] == lab]
    print(f"\n===== Label = {lab} ({len(subset)} rows) =====")
    sample = subset.sample(min(12, len(subset)), random_state=3)
    sample = sample.assign(slug=sample["Fact_Check_Link"].astype(str).str.split("/").str[-2])
    print(sample[["Eng_Trans_Statement", "slug"]].to_string())