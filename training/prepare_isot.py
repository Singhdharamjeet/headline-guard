import pandas as pd

fake = pd.read_csv("training/data/raw/Fake.csv")[["title"]].assign(label=1)
real = pd.read_csv("training/data/raw/True.csv")[["title"]].assign(label=0)
df = pd.concat([fake, real]).rename(columns={"title": "headline"})
df["headline"] = df["headline"].astype(str).str.strip()
df = df[df["headline"].str.len() >= 8].drop_duplicates("headline")
df.to_csv("training/data/fakenews.csv", index=False)
print(df["label"].value_counts())
print(df.sample(10, random_state=1).to_string())