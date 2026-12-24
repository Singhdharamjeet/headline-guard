"use client";
import { useState } from "react";

type Word = { word: string; weight: number };
type Part = { score: number; label: string; words: Word[] } | null;
type Result = { clickbait: Part; fake: Part };

function Highlight({ text, words }: { text: string; words: string[] }) {
  const set = new Set(words.map((w) => w.toLowerCase()));
  return (
    <p className="text-lg">
      {text.split(/(\s+)/).map((tok, i) => {
        const clean = tok.toLowerCase().split("'")[0].replace(/[^a-z0-9]/g, "");
        return set.has(clean) ? (
          <mark key={i} className="rounded bg-yellow-200 px-0.5 text-black">{tok}</mark>
        ) : (
          <span key={i}>{tok}</span>
        );
      })}
    </p>
  );
}

function Bar({ title, part }: { title: string; part: Part }) {
  if (!part) return null;
  const pct = Math.round(part.score * 100);
  const color = pct >= 70 ? "bg-red-500" : pct >= 40 ? "bg-amber-500" : "bg-green-500";
  return (
    <div className="rounded-xl border p-4">
      <div className="flex justify-between text-sm font-medium">
        <span>{title}</span>
        <span>{part.label} · {pct}%</span>
      </div>
      <div className="mt-2 h-2 rounded bg-gray-200">
        <div className={`h-2 rounded ${color}`} style={{ width: `${pct}%` }} />
      </div>
      {part.words.length > 0 && (
        <p className="mt-3 text-sm opacity-70">
          Signals: {part.words.map((w) => w.word).join(", ")}
        </p>
      )}
    </div>
  );
}

export default function Home() {
  const [text, setText] = useState("");
  const [checked, setChecked] = useState("");
  const [res, setRes] = useState<Result | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [fbMsg, setFbMsg] = useState("");

  async function check() {
    setLoading(true);
    setError("");
    setRes(null);
    setFbMsg("");
    try {
      const r = await fetch("/api/predict", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ headline: text }),
      });
      if (r.status === 422) throw new Error("Please enter a headline of 3 to 300 characters.");
      if (!r.ok) throw new Error(`Server error (${r.status}). Is the API running?`);
      setRes(await r.json());
      setChecked(text);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setLoading(false);
    }
  }

  async function sendFeedback(correct: boolean) {
    const r = await fetch("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        headline: checked,
        clickbait_score: res?.clickbait?.score ?? null,
        fake_score: res?.fake?.score ?? null,
        correct,
      }),
    });
    setFbMsg(r.ok ? "Thanks for the feedback." : "Feedback could not be saved yet.");
  }

  function clear() {
    setText("");
    setChecked("");
    setRes(null);
    setError("");
    setFbMsg("");
  }

  const signalWords = res?.clickbait?.words.map((w) => w.word) ?? [];

  return (
    <main className="mx-auto max-w-2xl p-6">
      <h1 className="text-2xl font-semibold">Headline checker</h1>
      <p className="mt-1 text-sm opacity-70">
        Flags clickbait style and suspicious wording. It does not verify facts.
      </p>

      <textarea
        className="mt-4 w-full rounded-xl border bg-transparent p-3"
        rows={3}
        maxLength={300}
        placeholder="Paste a headline…"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="mt-3 flex gap-2">
        <button
          onClick={check}
          disabled={loading || text.trim().length < 3}
          className="rounded-lg bg-black px-4 py-2 text-white disabled:opacity-50 dark:bg-white dark:text-black"
        >
          {loading ? "Checking…" : "Check"}
        </button>
        <button
          type="button"
          onClick={clear}
          disabled={loading || (!text && !checked && !res && !error && !fbMsg)}
          className="rounded-lg border border-gray-300 px-4 py-2 disabled:opacity-50 dark:border-gray-700"
        >
          Clear
        </button>
      </div>

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

      {res && (
        <div className="mt-6 space-y-3">
          <Highlight text={checked} words={signalWords} />
          <Bar title="Clickbait" part={res.clickbait} />
          <Bar title="Suspicious-wording score" part={res.fake} />
          <p className="text-xs opacity-60">
  Scores reflect writing style learned from past examples. They are not fact-checks.
</p>
          <div className="text-sm">
            {fbMsg || (
              <>
                Was this right?{" "}
                <button className="underline" onClick={() => sendFeedback(true)}>Yes</button>
                {" · "}
                <button className="underline" onClick={() => sendFeedback(false)}>No</button>
              </>
            )}
          </div>
        </div>
      )}
    </main>
  );
}