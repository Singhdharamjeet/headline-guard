import re
import numpy as np
from scipy.sparse import csr_matrix, hstack
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression


CLICKBAIT_PATTERNS = [
    r"\byou won't believe\b",
    r"\bwhat happend next\b",
    r"\bshocking\b",
    r"\bwill (blow|shock|amaze|change) your\b",
    r"\bthis is why\b",
    r"\bdoctors? (hate|don'?t want)\b",
    r"\bone weird trick\b",
    r"\bsecrets?\b",
    r"\bgone wrong\b",
    r"\bmind-?blowing\b",
    r"\bhere'?s(why|what|how)\b",
    r"\bcan'?t (stop|handle|even)\b",
    r"\bjaw-?dropping\b",
    r"\bgoes viral\b",
    r"\bgoes viral\b",
    r"\bbreaks the internet\b",
]

SENSATIONAL_FAKE = [
    r"\bbreaking\b",
    r"\bexposed\b",
    r"\bbombshell\b",
    r"\bcover-?up\b",
    r"\bthey don'?t want you to\b",
    r"\bmedia (won'?t|is hiding)\b",
    r"\bhoax\b",
    r"\bmiracle cure\b",
    r"\bdeep state\b",
    r"\bleaked\b",
    r"\bsecret(ly)?\b",
]
#list of phrases that signal clickbait and sensational wording.

def hand_features(h: str) ->list:
    words = h.split()
    letters = [c for c in h if c.isalpha()]
    caps_ratio = sum(c.isupper() for c in letters) / max(len(letters),1)
    return[
        len(words),
        caps_ratio,
        h.count('!'),
        h.count('?'),
        int(bool(re.match(r"^\d+\s", h))),
        int(bool(re.search(r"\b(this|these|here)\b",h,re.I))),
        sum(bool(re.search(p,h,re.I))for p in CLICKBAIT_PATTERNS),
        sum(bool(re.search(p,h,re.I))for p in SENSATIONAL_FAKE),
    ]

class HeadLineModel:
    def __init__(self):
        self.word = TfidfVectorizer(ngram_range=(1,2), min_df=1, max_features=30000,   #tf-idf over single words and word pairs.
                                    sublinear_tf = True, lowercase=True)
        self.char = TfidfVectorizer(analyzer="char_wb", ngram_range=(3,5), min_df=2,   # tf-idf over chunks, which handles misspelling and odd styling
                                    max_features=30000, sublinear_tf=True)
        self.clf = LogisticRegression(max_iter=1000, class_weight="balanced")           #the classifier stops it from favoring the larger class
        self.scale = None

    def _hand(self, texts):
        raw = np.array([hand_features(t) for t in texts], dtype = float)
        return raw

    def _X(self, texts, fit= False):
        raw = self._hand(texts)
        if fit:
            self.scale = raw.max(axis=0, keepdims=True) + 1e-9
            parts = [self.word.fit_transform(texts), self.char.fit_transform(texts)]
        else:
            parts = [self.word.transform(texts), self.char.transform(texts)]
        parts.append(csr_matrix(raw/self.scale))
        return hstack(parts).tocsr()

    def fit(self, texts, labels):                                                          #learn from headlines ans labels
        self.clf.fit(self._X(list(texts), fit=True), list(labels))
        return self

    def predict_proba(self, texts):
        return self.clf.predict_proba(self._X(list(texts)))[:,1]                            #Returns the probability that a headline is clickbait/ fake

    def explain(self, text, top_k=5):
        X = self.word.transform([text])
        coefs = self.clf.coef_[0][: len(self.word.vocabulary_)]
        names = self.word.get_feature_names_out()
        contrib = X.multiply(coefs).tocoo()
        pairs = sorted(zip(contrib.col, contrib.data), key=lambda p: -p[1])
        return [{"word": str(names[i]), "weight": round(float(w),4)}
                for i,w in pairs[:top_k] if w > 0]

