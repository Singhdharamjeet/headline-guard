import pandas as pd

df = pd.read_csv("training/data/raw/IFND.csv", encoding="latin-1", sep=None, engine="python")
df["lab"] = df["Label"].astype(str).str.strip().str.lower()

slug = df["Fact_Check_Link"].fillna("").astype(str).str.lower()
keys = ["false", "fake", "misleading", "hoax", "old-video", "unrelated",
        "doctored", "fabricat", "debunk", "misreport", "wrong", "not-", "no-"]
df["debunk_hint"] = slug.apply(lambda s: any(k in s for k in keys))

print("Rows with a fact-check link:", int((slug != "").sum()), "of", len(df))
print("\nShare of rows whose fact-check URL hints 'debunked', by label:")
print(df.groupby("lab")["debunk_hint"].agg(["mean", "size"]).round(3))

src = df["Fact_Check_Source"].fillna("unknown").astype(str)
top = src.value_counts().head(8).index
sub = df[src.isin(top)].assign(source=src[src.isin(top)])
print("\nShare of each label within the 8 biggest fact-check sources:")
print(pd.crosstab(sub["source"], sub["lab"], normalize="index").round(2))
print("\nRows per source:")
print(src.value_counts().head(8).to_string())