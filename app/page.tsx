"use client";

import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

type SignalWord = { word: string; weight: number };
type Part = { score: number; label: string; words: SignalWord[] } | null;
type Result = { clickbait: Part; fake: Part };
type FactCheckVerdict = "supported" | "contradicted" | "misleading" | "unverified";
type FactCheckSource = {
  title: string;
  source: string;
  url: string;
  published_at?: string;
  snippet?: string;
  kind?: string;
  rating?: string;
};
type FactCheckResult = {
  verdict: FactCheckVerdict;
  confidence: number;
  method: "llm" | "fact_check_db" | "headline_match";
  summary: string;
  mismatches: string[];
  sources: FactCheckSource[];
  note?: string | null;
};
type HighlightFilter = "all" | "clickbait" | "suspicious" | "none";
type BatchFilter = "all" | "flagged" | "errors";

type HistoryItem = {
  headline: string;
  result: Result;
  checkedAt: number;
};

type BatchRow = {
  headline: string;
  trueLabel: 0 | 1 | null;
  result?: Result;
  error?: string;
};

const MAX_LENGTH = 300;
const MIN_LENGTH = 3;
const HISTORY_KEY = "headline-guard:history:v1";
const EMPTY_HISTORY: HistoryItem[] = [];
const historyListeners = new Set<() => void>();
let historyCache: { raw: string | null; parsed: HistoryItem[] } = {
  raw: null,
  parsed: EMPTY_HISTORY,
};

function subscribeHistory(cb: () => void) {
  historyListeners.add(cb);
  const onStorage = (e: StorageEvent) => {
    if (e.key === HISTORY_KEY) cb();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    historyListeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

function getHistorySnapshot(): HistoryItem[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (raw === historyCache.raw) return historyCache.parsed;
    const parsed: unknown = raw ? JSON.parse(raw) : EMPTY_HISTORY;
    historyCache = {
      raw,
      parsed: Array.isArray(parsed) ? (parsed as HistoryItem[]) : EMPTY_HISTORY,
    };
    return historyCache.parsed;
  } catch {
    return EMPTY_HISTORY;
  }
}

function writeHistory(items: HistoryItem[]) {
  try {
    const raw = JSON.stringify(items);
    window.localStorage.setItem(HISTORY_KEY, raw);
    historyCache = { raw, parsed: items };
  } catch {
    historyCache = { raw: null, parsed: items };
  }
  historyListeners.forEach((cb) => cb());
}

const SAMPLES = [
  {
    tag: "Entity swap",
    headline:
      "amit shah Unveils Chaudhary Charan Singh Statue in village noorpur, hapur with chief minister Yogi adityanath and PM Modi",
  },
  {
    tag: "Real news",
    headline:
      "NHRC issues notices to Coal Ministry, West Bengal government over Asansol mine tragedy",
  },
  {
    tag: "Fake scheme",
    headline:
      "Government to give free laptops to all students under National Student Laptop Scheme; apply via link",
  },
];

function pct(score: number): number {
  return Math.round(score * 100);
}

function tierColor(score: number): string {
  if (score >= 0.7) return "var(--sw)";
  if (score >= 0.4) return "var(--cb)";
  return "var(--ok)";
}

function getVerdict(res: Result) {
  const cb = res.clickbait?.score ?? 0;
  const sw = res.fake?.score ?? 0;
  const peak = Math.max(cb, sw);

  if (peak >= 0.7) {
    const driver =
      cb >= 0.7 && sw >= 0.7
        ? "both clickbait and suspicious wording"
        : cb >= 0.7
          ? "clickbait style"
          : "suspicious wording";
    return {
      badge: "High risk style",
      title: "Elevated signals — review carefully",
      desc: `Strong ${driver} detected compared with neutral news headlines.`,
      color: "var(--sw)",
    };
  }
  if (peak >= 0.4) {
    const driver =
      cb >= 0.4 && sw >= 0.4
        ? "both clickbait and suspicious wording"
        : cb >= 0.4
          ? "clickbait style"
          : "suspicious wording";
    return {
      badge: "Moderate",
      title: "Moderate signals — worth a closer read",
      desc: `Some ${driver} patterns appeared. Verify against primary reporting before sharing.`,
      color: "var(--cb)",
    };
  }
  return {
    badge: "Low risk",
    title: "Low risk — neutral writing style",
    desc: "Few stylistic markers triggered. Neutral wording can still contain factual errors.",
    color: "var(--ok)",
  };
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || (ch === "\r" && next === "\n")) {
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
      if (ch === "\r") i++;
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c !== "")) rows.push(row);
  }
  return rows;
}

async function fetchFactCheck(
  headline: string,
  signal?: AbortSignal
): Promise<FactCheckResult> {
  const r = await fetch("/api/fact-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ headline }),
    signal,
  });
  if (r.status === 422) {
    throw new Error("Please enter a headline of 3 to 300 characters.");
  }
  if (!r.ok) {
    throw new Error(`Fact-check failed (${r.status}).`);
  }
  return r.json();
}

function getFactCheckMeta(verdict: FactCheckVerdict) {
  switch (verdict) {
    case "supported":
      return { label: "Supported", color: "var(--ok)" };
    case "contradicted":
      return { label: "Contradicted", color: "var(--sw)" };
    case "misleading":
      return { label: "Misleading", color: "var(--cb)" };
    default:
      return { label: "Unverified", color: "var(--muted)" };
  }
}

function getMethodLabel(method: FactCheckResult["method"]) {
  if (method === "llm") return "AI + Live Sources";
  if (method === "fact_check_db") return "Fact-Check Report";
  return "Live Headline Match";
}

function formatPubDate(raw?: string) {
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 16);
  return d.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

async function fetchPrediction(
  headline: string,
  signal?: AbortSignal
): Promise<Result> {
  const r = await fetch("/api/predict", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ headline }),
    signal,
  });
  if (r.status === 422) {
    throw new Error("Please enter a headline of 3 to 300 characters.");
  }
  if (!r.ok) {
    throw new Error(`Server error (${r.status}). Is the API running?`);
  }
  return r.json();
}

function HighlightedHeadline({
  text,
  result,
  filter,
  activeWord,
  onSelectWord,
}: {
  text: string;
  result: Result;
  filter: HighlightFilter;
  activeWord: string | null;
  onSelectWord: (word: string) => void;
}) {
  const cbMap = useMemo(() => {
    const m = new Map<string, number>();
    result.clickbait?.words.forEach((w) => {
      const k = w.word.toLowerCase();
      if (!k.includes(" ")) m.set(k, w.weight);
    });
    return m;
  }, [result.clickbait]);

  const swMap = useMemo(() => {
    const m = new Map<string, number>();
    result.fake?.words.forEach((w) => {
      const k = w.word.toLowerCase();
      if (!k.includes(" ")) m.set(k, w.weight);
    });
    return m;
  }, [result.fake]);

  const parts = useMemo(() => text.split(/([A-Za-z0-9']+)/), [text]);

  return (
    <p
      className="rounded-lg px-3.5 py-3 text-base sm:text-lg font-medium leading-relaxed"
      style={{
        background: "var(--background)",
        border: "1px solid var(--border)",
      }}
    >
      {parts.map((part, i) => {
        if (!/[A-Za-z0-9']/.test(part)) {
          return <React.Fragment key={i}>{part}</React.Fragment>;
        }
        const key = part.toLowerCase();
        const inCb =
          (filter === "all" || filter === "clickbait") && cbMap.has(key);
        const inSw =
          (filter === "all" || filter === "suspicious") && swMap.has(key);

        if (!inCb && !inSw) {
          return <React.Fragment key={i}>{part}</React.Fragment>;
        }

        const kind =
          inCb && inSw ? "hg-tok-both" : inCb ? "hg-tok-cb" : "hg-tok-sw";
        const isActive = activeWord === key;
        const isDim = activeWord !== null && !isActive;
        const tip = [
          cbMap.has(key) ? `CB: ${cbMap.get(key)!.toFixed(4)}` : null,
          swMap.has(key) ? `SW: ${swMap.get(key)!.toFixed(4)}` : null,
        ]
          .filter(Boolean)
          .join(" · ");

        return (
          <button
            key={i}
            type="button"
            title={tip}
            onClick={() => onSelectWord(key)}
            className={`hg-tok ${kind} ${isActive ? "hg-tok-active" : ""}`}
            style={isDim ? { opacity: 0.35 } : undefined}
          >
            {part}
          </button>
        );
      })}
    </p>
  );
}

function ScoreGauge({ score, color }: { score: number; color: string }) {
  const size = 60;
  const stroke = 6;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(1, score));
  const offset = circ * (1 - clamped);

  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--surface-muted)"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          style={{ transition: "stroke-dashoffset 450ms cubic-bezier(0.22, 1, 0.36, 1)" }}
        />
      </svg>
      <div
        className="absolute inset-0 flex items-center justify-center font-mono text-sm font-semibold tabular-nums"
        style={{ color }}
      >
        {pct(score)}%
      </div>
    </div>
  );
}

function VerdictIcon({ verdict }: { verdict: FactCheckVerdict }) {
  const color = getFactCheckMeta(verdict).color;
  if (verdict === "supported") {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        <path d="M9 12l2 2 4-4" />
      </svg>
    );
  }
  if (verdict === "contradicted") {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <path d="M15 9l-6 6M9 9l6 6" />
      </svg>
    );
  }
  if (verdict === "misleading") {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
        <path d="M12 9v4M12 17h.01" />
      </svg>
    );
  }
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01" />
    </svg>
  );
}

function ScoreCard({
  title,
  subtitle,
  part,
  accentVar,
  activeWord,
  onSelectWord,
}: {
  title: string;
  subtitle: string;
  part: Part;
  accentVar: string;
  activeWord: string | null;
  onSelectWord: (word: string) => void;
}) {
  if (!part) return null;
  const p = pct(part.score);
  const color = tierColor(part.score);
  const maxW = Math.max(...part.words.map((w) => w.weight), 0.01);

  return (
    <article className="hg-card rounded-2xl p-4 sm:p-5 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{title}</h3>
          <p className="text-xs mt-0.5 leading-snug" style={{ color: "var(--muted)" }}>
            {subtitle}
          </p>
          <span
            className="inline-block mt-2 text-xs font-medium px-2.5 py-0.5 rounded-full"
            style={{
              background: `color-mix(in srgb, ${color} 15%, transparent)`,
              color,
            }}
          >
            {part.label}
          </span>
        </div>
        <ScoreGauge score={part.score} color={color} />
      </div>

      {/* Thresholded bar */}
      <div className="space-y-1.5">
        <div
          className="relative h-2.5 rounded-full overflow-hidden"
          style={{ background: "var(--surface-muted)" }}
        >
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{ width: `${Math.max(2, p)}%`, background: color }}
          />
          <span
            className="absolute top-0 bottom-0 w-px"
            style={{ left: "40%", background: "var(--background)" }}
            title="40% moderate threshold"
          />
          <span
            className="absolute top-0 bottom-0 w-px"
            style={{ left: "50%", background: "var(--foreground)", opacity: 0.45 }}
            title="50% model label threshold"
          />
          <span
            className="absolute top-0 bottom-0 w-px"
            style={{ left: "70%", background: "var(--background)" }}
            title="70% elevated threshold"
          />
        </div>
        <div
          className="flex justify-between text-xs font-mono tabular-nums"
          style={{ color: "var(--muted)" }}
        >
          <span>0%</span>
          <span>40%</span>
          <span>50%</span>
          <span>70%</span>
          <span>100%</span>
        </div>
      </div>

      {/* Ranked signal weights */}
      <div
        className="pt-3 space-y-2"
        style={{ borderTop: "1px solid var(--border)" }}
      >
        <div
          className="flex items-center justify-between text-xs"
          style={{ color: "var(--muted)" }}
        >
          <span className="font-medium">Top contributing terms</span>
          <span>weight</span>
        </div>
        {part.words.length === 0 ? (
          <p className="text-xs italic" style={{ color: "var(--muted)" }}>
            No strong contributing terms detected.
          </p>
        ) : (
          <div className="space-y-1">
            {part.words.map((w) => {
              const key = w.word.toLowerCase();
              const isActive = activeWord === key;
              return (
                <button
                  key={`${w.word}-${w.weight}`}
                  type="button"
                  onClick={() => onSelectWord(key)}
                  className="w-full text-left flex items-center gap-2.5 px-2 py-1 rounded-md cursor-pointer transition hover:opacity-90"
                  style={{
                    background: isActive
                      ? `color-mix(in srgb, ${accentVar} 16%, transparent)`
                      : "transparent",
                  }}
                >
                  <span className="text-xs font-medium w-28 truncate shrink-0">
                    {w.word}
                  </span>
                  <span
                    className="flex-1 h-1.5 rounded-full overflow-hidden"
                    style={{ background: "var(--surface-muted)" }}
                  >
                    <span
                      className="block h-full rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.max(8, Math.round((w.weight / maxW) * 100))}%`,
                        background: accentVar,
                      }}
                    />
                  </span>
                  <span
                    className="text-xs font-mono tabular-nums w-12 text-right shrink-0"
                    style={{ color: "var(--muted)" }}
                  >
                    {w.weight.toFixed(3)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </article>
  );
}

export default function Home() {
  const [tab, setTab] = useState<"single" | "batch">("single");
  const [theme, setTheme] = useState<"system" | "dark" | "light">("system");
  const [text, setText] = useState("");
  const [checked, setChecked] = useState("");
  const [res, setRes] = useState<Result | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [autoFactCheck, setAutoFactCheck] = useState(true);
  const [fcRes, setFcRes] = useState<FactCheckResult | null>(null);
  const [fcLoading, setFcLoading] = useState(false);
  const [fcError, setFcError] = useState("");
  const [fbMsg, setFbMsg] = useState("");
  const [fbSending, setFbSending] = useState(false);
  const [highlightFilter, setHighlightFilter] =
    useState<HighlightFilter>("all");
  const [activeWord, setActiveWord] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const history = useSyncExternalStore(
    subscribeHistory,
    getHistorySnapshot,
    () => EMPTY_HISTORY
  );

  // Batch CSV state
  const [batchRows, setBatchRows] = useState<BatchRow[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState(0);
  const [threshold, setThreshold] = useState(0.5);
  const [batchFilter, setBatchFilter] = useState<BatchFilter>("all");

  const abortRef = useRef<AbortController | null>(null);
  const fcAbortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") {
      root.removeAttribute("data-theme");
    } else {
      root.setAttribute("data-theme", theme);
    }
  }, [theme]);

  async function runFactCheck(target: string) {
    const value = target.trim();
    if (value.length < MIN_LENGTH) return;
    fcAbortRef.current?.abort();
    const controller = new AbortController();
    fcAbortRef.current = controller;

    setFcLoading(true);
    setFcError("");
    setFcRes(null);
    try {
      const data = await fetchFactCheck(value, controller.signal);
      setFcRes(data);
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setFcError(
          e instanceof Error ? e.message : "Live fact-check unavailable."
        );
      }
    } finally {
      setFcLoading(false);
    }
  }

  async function check(overrideText?: string) {
    const value = (overrideText ?? text).trim();
    if (value.length < MIN_LENGTH) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError("");
    setFbMsg("");
    setActiveWord(null);
    setFcRes(null);
    setFcError("");

    if (autoFactCheck) {
      void runFactCheck(value);
    }

    try {
      const data = await fetchPrediction(value, controller.signal);
      setRes(data);
      setChecked(value);
      const nextHistory = [
        { headline: value, result: data, checkedAt: Date.now() },
        ...getHistorySnapshot().filter((item) => item.headline !== value),
      ].slice(0, 10);
      writeHistory(nextHistory);
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setError(e instanceof Error ? e.message : "Something went wrong");
      }
    } finally {
      setLoading(false);
    }
  }

  async function sendFeedback(correct: boolean) {
    if (!checked || fbSending) return;
    setFbSending(true);
    try {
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
      setFbMsg(
        r.ok
          ? "Thanks — feedback saved."
          : "Feedback could not be saved yet."
      );
    } catch {
      setFbMsg("Feedback could not be saved yet.");
    } finally {
      setFbSending(false);
    }
  }

  function clear() {
    abortRef.current?.abort();
    fcAbortRef.current?.abort();
    setText("");
    setChecked("");
    setRes(null);
    setError("");
    setFcRes(null);
    setFcError("");
    setFcLoading(false);
    setFbMsg("");
    setActiveWord(null);
    inputRef.current?.focus();
  }

  async function pasteClipboard() {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) {
        setText(clip.slice(0, MAX_LENGTH));
      }
    } catch {
      inputRef.current?.focus();
    }
  }

  function copySummary() {
    if (!res) return;
    const verdict = getVerdict(res);
    const lines = [
      `Headline: ${checked}`,
      `Verdict: ${verdict.badge}`,
      res.clickbait
        ? `Clickbait: ${pct(res.clickbait.score)}% (${res.clickbait.label})`
        : null,
      res.fake
        ? `Suspicious wording: ${pct(res.fake.score)}% (${res.fake.label})`
        : null,
    ].filter(Boolean);
    navigator.clipboard?.writeText(lines.join("\n")).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  async function handleCsvUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = "";

    const raw = await file.text();
    const parsed = parseCsv(raw);
    if (parsed.length < 2) return;

    const header = parsed[0].map((h) => h.toLowerCase());
    const hIdx = header.includes("headline") ? header.indexOf("headline") : 0;
    const lIdx = header.indexOf("label");

    const rows: BatchRow[] = parsed
      .slice(1)
      .map((cols) => {
        const rawLabel = lIdx >= 0 ? cols[lIdx] : "";
        return {
          headline: (cols[hIdx] ?? "").slice(0, MAX_LENGTH),
          trueLabel: (rawLabel === "0" ? 0 : rawLabel === "1" ? 1 : null) as
            | 0
            | 1
            | null,
        };
      })
      .filter((r) => r.headline.length >= MIN_LENGTH);

    setBatchRows(rows);
    setBatchProgress(0);
    setBatchRunning(true);

    const updated = [...rows];
    let done = 0;
    let cursor = 0;
    const CONCURRENCY = 3;

    async function worker() {
      while (cursor < updated.length) {
        const idx = cursor++;
        try {
          updated[idx] = {
            ...updated[idx],
            result: await fetchPrediction(updated[idx].headline),
          };
        } catch (err) {
          updated[idx] = {
            ...updated[idx],
            error: err instanceof Error ? err.message : "Failed",
          };
        }
        done++;
        setBatchProgress(done);
        setBatchRows([...updated]);
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, updated.length) }, () =>
        worker()
      )
    );
    setBatchRunning(false);
  }

  function exportBatchCsv() {
    const q = (v: string | number | null | undefined) =>
      `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [
      "headline,label,clickbait_score,suspicious_score,predicted",
      ...batchRows.map((r) => {
        const cb = r.result?.clickbait?.score ?? "";
        const sw = r.result?.fake?.score ?? "";
        const pred =
          r.result?.fake != null
            ? r.result.fake.score >= threshold
              ? 1
              : 0
            : "";
        return [q(r.headline), r.trueLabel ?? "", cb, sw, pred].join(",");
      }),
    ];
    const blob = new Blob([lines.join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "headline-guard-results.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  const batchMetrics = useMemo(() => {
    const scored = batchRows.filter((r) => r.result);
    const flagged = scored.filter(
      (r) => (r.result?.fake?.score ?? 0) >= threshold
    );
    const labeled = scored.filter(
      (r) => r.trueLabel !== null && r.result?.fake != null
    );
    let tp = 0,
      fp = 0,
      fn = 0,
      tn = 0;
    for (const r of labeled) {
      const pred = (r.result?.fake?.score ?? 0) >= threshold ? 1 : 0;
      if (pred === 1 && r.trueLabel === 1) tp++;
      else if (pred === 1 && r.trueLabel === 0) fp++;
      else if (pred === 0 && r.trueLabel === 1) fn++;
      else tn++;
    }
    const accuracy = labeled.length ? (tp + tn) / labeled.length : null;
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    const f1 =
      precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    return {
      scored,
      flagged,
      labeled,
      tp,
      fp,
      fn,
      tn,
      accuracy,
      precision,
      recall,
      f1,
    };
  }, [batchRows, threshold]);

  const verdict = res ? getVerdict(res) : null;
  const activeWordCb = activeWord
    ? res?.clickbait?.words.find((w) => w.word.toLowerCase() === activeWord)
    : undefined;
  const activeWordSw = activeWord
    ? res?.fake?.words.find((w) => w.word.toLowerCase() === activeWord)
    : undefined;

  const toggleTheme = () => {
    setTheme((prev) =>
      prev === "system" ? "dark" : prev === "dark" ? "light" : "system"
    );
  };

  return (
    <div className="min-h-full flex-1">
      <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8 space-y-6">
        {/* Header */}
        <header
          className="flex flex-col gap-4 pb-5 sm:flex-row sm:items-center sm:justify-between"
          style={{ borderBottom: "1px solid var(--border)" }}
        >
          <div className="flex items-center gap-3">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
              style={{
                background: "color-mix(in srgb, var(--accent) 15%, transparent)",
                border:
                  "1px solid color-mix(in srgb, var(--accent) 35%, transparent)",
                color: "var(--accent)",
              }}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <path d="M9 12l2 2 4-4" />
              </svg>
            </div>
            <div>
              <h1 className="text-lg sm:text-xl font-semibold tracking-tight leading-tight">
                Headline Guard
              </h1>
              <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
                Style analysis + live news &amp; fact-check verification
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <nav
              aria-label="Mode"
              className="hg-card flex items-center gap-1 rounded-lg p-1"
            >
              {(
                [
                  ["single", "Single check"],
                  ["batch", "Batch CSV"],
                ] as const
              ).map(([id, label]) => {
                const active = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    className="rounded-md px-3 py-1.5 text-xs font-medium cursor-pointer transition whitespace-nowrap"
                    style={
                      active
                        ? {
                            background: "var(--accent)",
                            color: "var(--accent-foreground)",
                          }
                        : { color: "var(--muted)" }
                    }
                  >
                    {label}
                  </button>
                );
              })}
            </nav>

            <button
              type="button"
              onClick={toggleTheme}
              title={`Theme: ${theme}`}
              className="hg-pill rounded-lg px-2.5 py-2 text-xs font-medium cursor-pointer capitalize transition hover:opacity-85"
            >
              {theme === "system" ? "Auto" : theme}
            </button>
          </div>
        </header>

        {tab === "single" ? (
          <main className="space-y-6">
            {/* Input Composer */}
            <section className="hg-card rounded-2xl p-5 sm:p-7 space-y-5">
              <div className="space-y-2">
                <div
                  className="inline-flex items-center gap-2 rounded-full px-2.5 py-1 text-xs font-medium"
                  style={{
                    background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                    color: "var(--accent)",
                    border: "1px solid color-mix(in srgb, var(--accent) 26%, transparent)",
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full animate-pulse"
                    style={{ background: "var(--accent)" }}
                  />
                  ML Style Detection &middot; Live News Cross-Check
                </div>
                <h2 className="text-xl sm:text-2xl font-semibold tracking-tight leading-tight">
                  Check a headline before you share it
                </h2>
                <p
                  className="text-xs sm:text-sm max-w-2xl"
                  style={{ color: "var(--muted)" }}
                >
                  Spot sensational clickbait phrasing, inspect suspicious wording signals, and cross-check claims against live news and fact-check reports.
                </p>
              </div>

              <textarea
                ref={inputRef}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    check();
                  }
                }}
                rows={3}
                maxLength={MAX_LENGTH}
                placeholder="Paste a headline or viral message to verify…"
                className="hg-textarea w-full resize-none rounded-xl p-4 text-sm sm:text-base leading-relaxed outline-none"
              />

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => check()}
                    disabled={loading || text.trim().length < MIN_LENGTH}
                    className="hg-btn-primary inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="11" cy="11" r="8" />
                      <path d="M21 21l-4.35-4.35" />
                    </svg>
                    {loading ? "Checking…" : "Check headline"}
                  </button>
                  <button
                    type="button"
                    onClick={pasteClipboard}
                    className="hg-pill rounded-lg px-3 py-2 text-xs font-medium cursor-pointer transition hover:opacity-85"
                  >
                    Paste
                  </button>
                  <button
                    type="button"
                    onClick={clear}
                    disabled={
                      loading || (!text && !checked && !res && !error && !fbMsg)
                    }
                    className="hg-pill rounded-lg px-3 py-2 text-xs font-medium cursor-pointer transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-45"
                    style={{ color: "var(--muted)" }}
                  >
                    Clear
                  </button>
                  <label
                    className="flex items-center gap-1.5 ml-1 cursor-pointer select-none"
                    style={{ color: "var(--muted)" }}
                  >
                    <input
                      type="checkbox"
                      checked={autoFactCheck}
                      onChange={(e) => setAutoFactCheck(e.target.checked)}
                      style={{ accentColor: "var(--accent)" }}
                    />
                    <span>Live fact-check</span>
                  </label>
                  <span
                    className="hidden sm:inline ml-1"
                    style={{ color: "var(--muted)" }}
                  >
                    Ctrl + Enter
                  </span>
                </div>

                <span
                  className="font-mono tabular-nums"
                  style={{
                    color:
                      text.length >= 295
                        ? "var(--sw)"
                        : text.length >= 260
                          ? "var(--cb)"
                          : "var(--muted)",
                  }}
                >
                  {text.length} / {MAX_LENGTH}
                </span>
              </div>

              {/* Sample Chips */}
              <div
                className="pt-3 flex flex-wrap items-center gap-2"
                style={{ borderTop: "1px solid var(--border)" }}
              >
                <span
                  className="text-xs font-medium mr-1"
                  style={{ color: "var(--muted)" }}
                >
                  Try:
                </span>
                {SAMPLES.map((s) => {
                  const dotColor =
                    s.tag === "Real news"
                      ? "var(--ok)"
                      : s.tag === "Entity swap"
                        ? "var(--sw)"
                        : "var(--cb)";
                  return (
                    <button
                      key={s.tag}
                      type="button"
                      onClick={() => {
                        setText(s.headline);
                        check(s.headline);
                      }}
                      className="hg-pill flex max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-xs cursor-pointer"
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full shrink-0"
                        style={{ background: dotColor }}
                      />
                      <span className="font-medium shrink-0">{s.tag}</span>
                      <span
                        className="truncate max-w-[175px] sm:max-w-[215px]"
                        style={{ color: "var(--muted)" }}
                      >
                        {s.headline}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {error && (
              <div
                className="rounded-xl p-4 text-sm font-medium"
                style={{
                  background: "color-mix(in srgb, var(--sw) 12%, var(--surface))",
                  border:
                    "1px solid color-mix(in srgb, var(--sw) 40%, var(--border))",
                  color: "var(--sw)",
                }}
              >
                {error}
              </div>
            )}

            {loading && !res && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="hg-card rounded-xl p-5 h-44 animate-pulse" />
                <div className="hg-card rounded-xl p-5 h-44 animate-pulse" />
              </div>
            )}

            {/* Result Section */}
            {res && verdict && (
              <section className="space-y-4 hg-fade-up">
                {/* Verdict Banner */}
                <div
                  className="rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
                  style={{
                    background: `linear-gradient(135deg, color-mix(in srgb, ${verdict.color} 13%, var(--surface)), var(--surface))`,
                    border: `1px solid color-mix(in srgb, ${verdict.color} 35%, var(--border))`,
                    boxShadow: "var(--shadow-card)",
                  }}
                >
                  <div className="space-y-1 min-w-0">
                    <span
                      className="inline-block text-xs font-semibold px-2.5 py-0.5 rounded-full"
                      style={{
                        background: `color-mix(in srgb, ${verdict.color} 20%, transparent)`,
                        color: verdict.color,
                      }}
                    >
                      Writing style &middot; {verdict.badge}
                    </span>
                    <h3 className="text-sm sm:text-base font-semibold pt-0.5">
                      {verdict.title}
                    </h3>
                    <p className="text-xs" style={{ color: "var(--muted)" }}>
                      {verdict.desc}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={copySummary}
                    className="hg-pill shrink-0 self-start sm:self-auto rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer whitespace-nowrap"
                  >
                    {copied ? "Copied" : "Copy summary"}
                  </button>
                </div>

                {/* Live Fact-Check Card */}
                <article
                  className="hg-card rounded-2xl p-4 sm:p-5 space-y-3.5"
                  style={{
                    borderLeftWidth: "4px",
                    borderLeftColor: fcRes
                      ? getFactCheckMeta(fcRes.verdict).color
                      : "var(--accent)",
                  }}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      {fcRes && <VerdictIcon verdict={fcRes.verdict} />}
                      <h3 className="text-sm sm:text-base font-semibold">Live fact-check</h3>
                      {fcRes && (
                        <>
                          <span
                            className="text-xs font-semibold px-2.5 py-0.5 rounded-full"
                            style={{
                              background: `color-mix(in srgb, ${getFactCheckMeta(fcRes.verdict).color} 18%, transparent)`,
                              color: getFactCheckMeta(fcRes.verdict).color,
                            }}
                          >
                            {getFactCheckMeta(fcRes.verdict).label}
                            {fcRes.confidence > 0
                              ? ` · ${Math.round(fcRes.confidence * 100)}%`
                              : ""}
                          </span>
                          <span
                            className="hg-pill text-xs px-2 py-0.5 rounded-full"
                            style={{ color: "var(--muted)" }}
                          >
                            {getMethodLabel(fcRes.method)}
                          </span>
                        </>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={fcLoading}
                      onClick={() => runFactCheck(checked)}
                      className="hg-pill w-fit rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer transition hover:opacity-85 disabled:opacity-45"
                    >
                      {fcLoading
                        ? "Checking sources…"
                        : fcRes
                          ? "Re-check live"
                          : "Verify facts live"}
                    </button>
                  </div>

                  {fcLoading && (
                    <div className="space-y-2.5">
                      <div
                        className="h-3.5 w-3/4 rounded-full animate-pulse"
                        style={{ background: "var(--surface-muted)" }}
                      />
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div className="h-16 rounded-xl animate-pulse" style={{ background: "var(--surface-muted)" }} />
                        <div className="h-16 rounded-xl animate-pulse" style={{ background: "var(--surface-muted)" }} />
                      </div>
                      <p className="text-xs" style={{ color: "var(--muted)" }}>
                        Searching live news reports and fact-checkers…
                      </p>
                    </div>
                  )}

                  {fcError && (
                    <p className="text-xs font-medium" style={{ color: "var(--sw)" }}>
                      {fcError}
                    </p>
                  )}

                  {!fcLoading && !fcError && !fcRes && (
                    <p className="text-xs" style={{ color: "var(--muted)" }}>
                      Live fact-checking was skipped for this run. Click{" "}
                      <strong>Verify facts live</strong> to cross-check this
                      headline against current news reports.
                    </p>
                  )}

                  {fcRes && (
                    <div className="space-y-3">
                      <p className="text-xs sm:text-sm leading-relaxed">
                        {fcRes.summary}
                      </p>

                      {fcRes.mismatches.length > 0 && (
                        <div
                          className="rounded-lg px-3 py-2.5 space-y-1 text-xs"
                          style={{
                            background: `color-mix(in srgb, ${getFactCheckMeta(fcRes.verdict).color} 10%, transparent)`,
                            border: `1px solid color-mix(in srgb, ${getFactCheckMeta(fcRes.verdict).color} 30%, var(--border))`,
                          }}
                        >
                          <div
                            className="font-semibold"
                            style={{
                              color: getFactCheckMeta(fcRes.verdict).color,
                            }}
                          >
                            Detected discrepancy
                          </div>
                          {fcRes.mismatches.map((m, i) => (
                            <p key={i} className="leading-snug">
                              &bull; {m}
                            </p>
                          ))}
                        </div>
                      )}

                      {fcRes.sources.length > 0 && (
                        <div className="space-y-1.5">
                          <div
                            className="text-xs font-medium"
                            style={{ color: "var(--muted)" }}
                          >
                            Live sources ({fcRes.sources.length})
                          </div>
                          <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {fcRes.sources.map((src, i) => (
                              <li key={`${src.url}-${i}`}>
                                <a
                                  href={src.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="hg-source-card flex flex-col justify-between h-full rounded-xl p-3 text-xs"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <span className="font-medium leading-snug line-clamp-2">
                                      {src.title}
                                    </span>
                                    <svg
                                      width="13"
                                      height="13"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className="shrink-0 mt-0.5 opacity-55"
                                      aria-hidden="true"
                                    >
                                      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                                      <path d="M15 3h6v6" />
                                      <path d="M10 14L21 3" />
                                    </svg>
                                  </div>
                                  <div
                                    className="mt-2 flex items-center justify-between gap-2"
                                    style={{ color: "var(--muted)" }}
                                  >
                                    <span className="truncate font-semibold">
                                      {src.source}
                                    </span>
                                    {src.published_at && (
                                      <span className="shrink-0 font-mono tabular-nums">
                                        {formatPubDate(src.published_at)}
                                      </span>
                                    )}
                                  </div>
                                </a>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {fcRes.note && (
                        <p className="text-xs" style={{ color: "var(--muted)" }}>
                          {fcRes.note}
                        </p>
                      )}
                    </div>
                  )}
                </article>

                {/* Signal X-Ray */}
                <article className="hg-card rounded-xl p-4 sm:p-5 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold">Signal X-Ray</h3>
                      <p
                        className="text-xs mt-0.5"
                        style={{ color: "var(--muted)" }}
                      >
                        Highlights contributing terms from both models inline.
                        Click any term to inspect its weights.
                      </p>
                    </div>
                    <div
                      className="flex w-fit items-center gap-1 rounded-lg p-1 shrink-0"
                      style={{
                        background: "var(--background)",
                        border: "1px solid var(--border)",
                      }}
                    >
                      {(
                        [
                          ["all", "All"],
                          ["clickbait", "Clickbait"],
                          ["suspicious", "Suspicious"],
                          ["none", "None"],
                        ] as const
                      ).map(([id, label]) => {
                        const active = highlightFilter === id;
                        return (
                          <button
                            key={id}
                            type="button"
                            onClick={() => setHighlightFilter(id)}
                            className="rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition"
                            style={
                              active
                                ? {
                                    background: "var(--accent)",
                                    color: "var(--accent-foreground)",
                                  }
                                : { color: "var(--muted)" }
                            }
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <HighlightedHeadline
                    text={checked}
                    result={res}
                    filter={highlightFilter}
                    activeWord={activeWord}
                    onSelectWord={(w) =>
                      setActiveWord((prev) => (prev === w ? null : w))
                    }
                  />

                  {activeWord && (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs"
                      style={{
                        background:
                          "color-mix(in srgb, var(--accent) 10%, transparent)",
                        border:
                          "1px solid color-mix(in srgb, var(--accent) 30%, transparent)",
                      }}
                    >
                      <span>
                        Focused term:{" "}
                        <strong className="font-mono">{activeWord}</strong>{" "}
                        &middot; Clickbait:{" "}
                        <strong className="font-mono tabular-nums">
                          {activeWordCb
                            ? activeWordCb.weight.toFixed(4)
                            : "—"}
                        </strong>{" "}
                        &middot; Suspicious:{" "}
                        <strong className="font-mono tabular-nums">
                          {activeWordSw
                            ? activeWordSw.weight.toFixed(4)
                            : "—"}
                        </strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveWord(null)}
                        className="underline cursor-pointer"
                      >
                        Clear focus
                      </button>
                    </div>
                  )}

                  <div
                    className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs"
                    style={{ color: "var(--muted)" }}
                  >
                    <span className="flex items-center gap-1.5">
                      <span
                        className="inline-block h-2 w-3 rounded-sm"
                        style={{
                          background:
                            "color-mix(in srgb, var(--cb) 35%, transparent)",
                          borderBottom: "2px solid var(--cb)",
                        }}
                      />
                      Clickbait
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span
                        className="inline-block h-2 w-3 rounded-sm"
                        style={{
                          background:
                            "color-mix(in srgb, var(--sw) 32%, transparent)",
                          borderBottom: "2px solid var(--sw)",
                        }}
                      />
                      Suspicious wording
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span
                        className="inline-block h-2 w-3 rounded-sm"
                        style={{
                          background:
                            "linear-gradient(135deg, color-mix(in srgb, var(--cb) 45%, transparent) 50%, color-mix(in srgb, var(--sw) 40%, transparent) 50%)",
                          borderBottom: "2px solid var(--accent)",
                        }}
                      />
                      Both models
                    </span>
                  </div>
                </article>

                {/* Two Score Cards */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <ScoreCard
                    title="Clickbait style"
                    subtitle="Sensational phrasing, curiosity gaps & urgency"
                    part={res.clickbait}
                    accentVar="var(--cb)"
                    activeWord={activeWord}
                    onSelectWord={(w) =>
                      setActiveWord((prev) => (prev === w ? null : w))
                    }
                  />
                  <ScoreCard
                    title="Suspicious wording"
                    subtitle="Patterns learned from unreliable or viral claims"
                    part={res.fake}
                    accentVar="var(--sw)"
                    activeWord={activeWord}
                    onSelectWord={(w) =>
                      setActiveWord((prev) => (prev === w ? null : w))
                    }
                  />
                </div>

                {/* Disclaimer + Feedback */}
                <div className="hg-card rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span style={{ color: "var(--muted)" }}>
                    Scores reflect writing style learned from past examples.
                    They are not fact-checks.
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    {fbMsg ? (
                      <span className="font-medium" style={{ color: "var(--ok)" }}>
                        {fbMsg}
                      </span>
                    ) : (
                      <>
                        <span style={{ color: "var(--muted)" }}>
                          Was this right?
                        </span>
                        <button
                          type="button"
                          disabled={fbSending}
                          onClick={() => sendFeedback(true)}
                          className="hg-pill rounded-md px-2.5 py-1 font-medium cursor-pointer hover:opacity-85 disabled:opacity-45"
                        >
                          Yes
                        </button>
                        <button
                          type="button"
                          disabled={fbSending}
                          onClick={() => sendFeedback(false)}
                          className="hg-pill rounded-md px-2.5 py-1 font-medium cursor-pointer hover:opacity-85 disabled:opacity-45"
                        >
                          No
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </section>
            )}

            {/* Empty State */}
            {!res && !loading && !error && (
              <div className="hg-card rounded-xl p-6 text-center space-y-1.5">
                <p className="text-sm font-medium">No headline analyzed yet</p>
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  Paste a headline above or click one of the example chips to
                  inspect both model scores and highlighted terms.
                </p>
              </div>
            )}

            {/* History */}
            {history.length > 0 && (
              <section className="hg-card rounded-xl p-4 sm:p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">
                    Recent checks{" "}
                    <span
                      className="ml-1 text-xs font-mono tabular-nums"
                      style={{ color: "var(--muted)" }}
                    >
                      {history.length}
                    </span>
                  </h3>
                  <button
                    type="button"
                    onClick={() => writeHistory([])}
                    className="text-xs underline cursor-pointer"
                    style={{ color: "var(--muted)" }}
                  >
                    Clear history
                  </button>
                </div>
                <div
                  className="divide-y"
                  style={{ borderColor: "var(--border)" }}
                >
                  {history.map((item) => (
                    <button
                      key={item.headline}
                      type="button"
                      onClick={() => {
                        abortRef.current?.abort();
                        fcAbortRef.current?.abort();
                        setText(item.headline);
                        setChecked(item.headline);
                        setRes(item.result);
                        setFcRes(null);
                        setFcError("");
                        setFcLoading(false);
                        setError("");
                        setFbMsg("");
                        setActiveWord(null);
                      }}
                      className="flex w-full items-center justify-between gap-3 py-2.5 text-left cursor-pointer transition hover:opacity-80"
                    >
                      <span className="truncate text-xs sm:text-sm min-w-0">
                        {item.headline}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-xs font-mono tabular-nums">
                        {item.result.clickbait && (
                          <span
                            className="rounded-full px-2 py-0.5 font-medium"
                            style={{
                              background: `color-mix(in srgb, ${tierColor(item.result.clickbait.score)} 15%, transparent)`,
                              color: tierColor(item.result.clickbait.score),
                            }}
                          >
                            CB {pct(item.result.clickbait.score)}%
                          </span>
                        )}
                        {item.result.fake && (
                          <span
                            className="rounded-full px-2 py-0.5 font-medium"
                            style={{
                              background: `color-mix(in srgb, ${tierColor(item.result.fake.score)} 15%, transparent)`,
                              color: tierColor(item.result.fake.score),
                            }}
                          >
                            SW {pct(item.result.fake.score)}%
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}
          </main>
        ) : (
          <main className="space-y-5">
            <section className="hg-card rounded-xl p-4 sm:p-6 space-y-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1">
                  <h2 className="text-base sm:text-lg font-semibold tracking-tight">
                    Batch CSV evaluation
                  </h2>
                  <p
                    className="text-xs sm:text-sm"
                    style={{ color: "var(--muted)" }}
                  >
                    Upload a UTF-8 CSV with a{" "}
                    <code className="font-mono">headline</code> column (and
                    optional <code className="font-mono">label</code>:{" "}
                    <code className="font-mono">0</code> real,{" "}
                    <code className="font-mono">1</code> suspicious) to score
                    every row against <code className="font-mono">/api/predict</code>.
                  </p>
                </div>
                <label
                  className="w-fit shrink-0 cursor-pointer rounded-lg px-4 py-2 text-xs font-medium transition hover:opacity-90"
                  style={{
                    background: "var(--accent)",
                    color: "var(--accent-foreground)",
                  }}
                >
                  {batchRunning
                    ? `Scoring ${batchProgress}/${batchRows.length}…`
                    : "Upload CSV"}
                  <input
                    type="file"
                    accept=".csv,text/csv"
                    className="hidden"
                    disabled={batchRunning}
                    onChange={handleCsvUpload}
                  />
                </label>
              </div>

              <div
                className="flex flex-col gap-3 pt-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                style={{ borderTop: "1px solid var(--border)" }}
              >
                <label
                  className="flex items-center gap-3"
                  style={{ color: "var(--muted)" }}
                >
                  <span>Flag threshold</span>
                  <input
                    type="range"
                    min={0.2}
                    max={0.8}
                    step={0.01}
                    value={threshold}
                    onChange={(e) => setThreshold(Number(e.target.value))}
                    className="w-36"
                    style={{ accentColor: "var(--accent)" }}
                  />
                  <span
                    className="font-mono font-medium tabular-nums"
                    style={{ color: "var(--foreground)" }}
                  >
                    {pct(threshold)}%
                  </span>
                </label>

                <div className="flex flex-wrap items-center gap-1.5">
                  {(["all", "flagged", "errors"] as const).map((f) => {
                    const active = batchFilter === f;
                    return (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setBatchFilter(f)}
                        className="rounded-md px-2.5 py-1 text-xs font-medium capitalize cursor-pointer transition"
                        style={
                          active
                            ? {
                                background: "var(--accent)",
                                color: "var(--accent-foreground)",
                              }
                            : { color: "var(--muted)" }
                        }
                      >
                        {f}
                      </button>
                    );
                  })}
                  {batchRows.length > 0 && (
                    <button
                      type="button"
                      onClick={exportBatchCsv}
                      className="hg-pill ml-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer hover:opacity-85"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
              </div>
            </section>

            {batchRows.length > 0 ? (
              <>
                <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <div className="hg-card rounded-xl p-3.5">
                    <div className="text-xs" style={{ color: "var(--muted)" }}>
                      Rows scored
                    </div>
                    <div className="mt-1 font-mono text-xl font-semibold tabular-nums">
                      {batchMetrics.scored.length} / {batchRows.length}
                    </div>
                  </div>
                  <div className="hg-card rounded-xl p-3.5">
                    <div className="text-xs" style={{ color: "var(--muted)" }}>
                      Flagged (SW ≥ thresh)
                    </div>
                    <div className="mt-1 font-mono text-xl font-semibold tabular-nums">
                      {batchMetrics.flagged.length}
                    </div>
                  </div>
                  <div className="hg-card rounded-xl p-3.5">
                    <div className="text-xs" style={{ color: "var(--muted)" }}>
                      Precision
                    </div>
                    <div className="mt-1 font-mono text-xl font-semibold tabular-nums">
                      {batchMetrics.labeled.length
                        ? `${Math.round(batchMetrics.precision * 100)}%`
                        : "—"}
                    </div>
                  </div>
                  <div className="hg-card rounded-xl p-3.5">
                    <div className="text-xs" style={{ color: "var(--muted)" }}>
                      Accuracy
                    </div>
                    <div className="mt-1 font-mono text-xl font-semibold tabular-nums">
                      {batchMetrics.accuracy !== null
                        ? `${Math.round(batchMetrics.accuracy * 100)}%`
                        : "—"}
                    </div>
                  </div>
                </section>

                {batchMetrics.labeled.length > 0 && (
                  <section className="hg-card rounded-xl p-4 sm:p-5 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
                    <div className="grid grid-cols-2 gap-2 text-xs max-w-xs w-full">
                      <div
                        className="rounded-lg p-2.5 text-center"
                        style={{
                          background:
                            "color-mix(in srgb, var(--ok) 15%, transparent)",
                        }}
                      >
                        <div style={{ color: "var(--muted)" }}>
                          True Neg (0→0)
                        </div>
                        <div className="font-mono text-lg font-semibold tabular-nums">
                          {batchMetrics.tn}
                        </div>
                      </div>
                      <div
                        className="rounded-lg p-2.5 text-center"
                        style={{
                          background:
                            "color-mix(in srgb, var(--cb) 15%, transparent)",
                        }}
                      >
                        <div style={{ color: "var(--muted)" }}>
                          False Pos (0→1)
                        </div>
                        <div className="font-mono text-lg font-semibold tabular-nums">
                          {batchMetrics.fp}
                        </div>
                      </div>
                      <div
                        className="rounded-lg p-2.5 text-center"
                        style={{
                          background:
                            "color-mix(in srgb, var(--sw) 15%, transparent)",
                        }}
                      >
                        <div style={{ color: "var(--muted)" }}>
                          False Neg (1→0)
                        </div>
                        <div className="font-mono text-lg font-semibold tabular-nums">
                          {batchMetrics.fn}
                        </div>
                      </div>
                      <div
                        className="rounded-lg p-2.5 text-center"
                        style={{
                          background:
                            "color-mix(in srgb, var(--ok) 15%, transparent)",
                        }}
                      >
                        <div style={{ color: "var(--muted)" }}>
                          True Pos (1→1)
                        </div>
                        <div className="font-mono text-lg font-semibold tabular-nums">
                          {batchMetrics.tp}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-6 text-xs">
                      <div>
                        <span style={{ color: "var(--muted)" }}>Precision</span>
                        <div className="font-mono text-lg font-semibold tabular-nums">
                          {Math.round(batchMetrics.precision * 100)}%
                        </div>
                      </div>
                      <div>
                        <span style={{ color: "var(--muted)" }}>Recall</span>
                        <div className="font-mono text-lg font-semibold tabular-nums">
                          {Math.round(batchMetrics.recall * 100)}%
                        </div>
                      </div>
                      <div>
                        <span style={{ color: "var(--muted)" }}>F1 Score</span>
                        <div className="font-mono text-lg font-semibold tabular-nums">
                          {Math.round(batchMetrics.f1 * 100)}%
                        </div>
                      </div>
                    </div>
                  </section>
                )}

                <section className="hg-card overflow-hidden rounded-xl">
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs sm:text-sm">
                      <thead>
                        <tr
                          className="text-xs"
                          style={{
                            color: "var(--muted)",
                            borderBottom: "1px solid var(--border)",
                            background: "var(--surface-muted)",
                          }}
                        >
                          <th className="px-3 py-2.5 font-medium">Headline</th>
                          <th className="px-3 py-2.5 text-right font-medium">
                            CB
                          </th>
                          <th className="px-3 py-2.5 text-right font-medium">
                            SW
                          </th>
                          <th className="px-3 py-2.5 font-medium">Verdict</th>
                          <th className="px-3 py-2.5 font-medium">True</th>
                        </tr>
                      </thead>
                      <tbody>
                        {batchRows
                          .filter((r) => {
                            if (!r.result?.fake) return batchFilter === "all";
                            const pred = r.result.fake.score >= threshold ? 1 : 0;
                            if (batchFilter === "flagged") return pred === 1;
                            if (batchFilter === "errors")
                              return (
                                r.trueLabel !== null && pred !== r.trueLabel
                              );
                            return true;
                          })
                          .map((r, idx) => {
                            const pred =
                              r.result?.fake != null
                                ? r.result.fake.score >= threshold
                                  ? 1
                                  : 0
                                : null;
                            const mismatch =
                              pred !== null &&
                              r.trueLabel !== null &&
                              pred !== r.trueLabel;
                            return (
                              <tr
                                key={`${r.headline}-${idx}`}
                                style={{
                                  borderTop: "1px solid var(--border)",
                                }}
                              >
                                <td className="min-w-[240px] px-3 py-2.5">
                                  {r.headline}
                                  {r.error && (
                                    <div
                                      className="text-xs mt-0.5"
                                      style={{ color: "var(--sw)" }}
                                    >
                                      {r.error}
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
                                  {r.result?.clickbait
                                    ? `${pct(r.result.clickbait.score)}%`
                                    : r.error
                                      ? "err"
                                      : "…"}
                                </td>
                                <td
                                  className="px-3 py-2.5 text-right font-mono text-xs font-medium tabular-nums"
                                  style={
                                    r.result?.fake
                                      ? {
                                          color: tierColor(
                                            r.result.fake.score
                                          ),
                                        }
                                      : undefined
                                  }
                                >
                                  {r.result?.fake
                                    ? `${pct(r.result.fake.score)}%`
                                    : r.error
                                      ? "err"
                                      : "…"}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2.5 text-xs">
                                  {pred === null ? (
                                    "—"
                                  ) : (
                                    <span
                                      className="rounded-full px-2 py-0.5 font-medium"
                                      style={{
                                        background: `color-mix(in srgb, ${pred ? "var(--sw)" : "var(--ok)"} 15%, transparent)`,
                                        color: pred
                                          ? "var(--sw)"
                                          : "var(--ok)",
                                      }}
                                    >
                                      {pred ? "Flagged" : "Clear"}
                                    </span>
                                  )}
                                  {mismatch && (
                                    <span
                                      className="ml-1.5 font-medium"
                                      style={{ color: "var(--cb)" }}
                                    >
                                      Mismatch
                                    </span>
                                  )}
                                </td>
                                <td
                                  className="px-3 py-2.5 font-mono text-xs"
                                  style={{ color: "var(--muted)" }}
                                >
                                  {r.trueLabel ?? "—"}
                                </td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            ) : (
              <div className="hg-card rounded-xl p-8 text-center space-y-1.5">
                <p className="text-sm font-medium">No CSV loaded yet</p>
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  Click <strong>Upload CSV</strong> above to evaluate a file
                  such as{" "}
                  <code className="font-mono">training/data/india_test.csv</code>
                  .
                </p>
              </div>
            )}
          </main>
        )}

        <footer
          className="pt-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs"
          style={{
            borderTop: "1px solid var(--border)",
            color: "var(--muted)",
          }}
        >
          <span>
            Scores reflect writing style learned from past examples. They do not
            verify factual accuracy.
          </span>
          <span className="font-mono">Headline Guard</span>
        </footer>
      </div>
    </div>
  );
}
