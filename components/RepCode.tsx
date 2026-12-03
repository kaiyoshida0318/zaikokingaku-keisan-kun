"use client";

import { useRef, useState } from "react";
import { repKey, type ProductRow, type RepSource } from "@/lib/data";

/** 代表商品コードの入力候補（今ある代表商品コード）。<RepCodeOptions> を画面に1つ置いて、入力欄の list に渡す */
export const REP_CODE_LIST_ID = "rep-code-options";

export type RepChangeHandler = (rows: ProductRow[], rep: string) => Promise<boolean>;

export function RepCodeOptions({ products }: { products: ProductRow[] }) {
  const seen = new Map<string, string>();
  for (const row of products) if (!seen.has(repKey(row.repCode))) seen.set(repKey(row.repCode), row.repCode);
  return (
    <datalist id={REP_CODE_LIST_ID}>
      {[...seen.values()].sort().map((code) => (
        <option key={code} value={code} />
      ))}
    </datalist>
  );
}

/**
 * 代表商品コードのセル。押すとその場で入力欄になる。
 * Enter・欄の外を押す → 保存 / Esc → やめる / 空欄にして保存 → 直した値を消す（NEの代表商品コード、なければ商品コードに戻る）。
 */
export function RepCodeCell({
  value,
  source,
  fallback,
  onSave,
}: {
  /** 今の代表商品コード */
  value: string;
  /** どこから来た値か：manual = 画面で直した / ne = NE / self = 商品コードそのまま */
  source: RepSource;
  /** 空欄で保存したときに戻る値（NEの代表商品コード、なければ商品コード） */
  fallback: string;
  onSave: (rep: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const skipBlur = useRef(false);

  async function commit() {
    setEditing(false);
    const next = draft.trim();
    // 変わっていなければ何もしない（直した値を消すときは、同じ文字でも保存する）
    if (next ? repKey(next) === repKey(value) : source !== "manual") return;
    setSaving(true);
    await onSave(next);
    setSaving(false);
  }

  if (editing) {
    return (
      <input
        className="rep-input"
        autoFocus
        value={draft}
        list={REP_CODE_LIST_ID}
        placeholder={fallback}
        aria-label="代表商品コード"
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={(event) => event.target.select()}
        onBlur={() => {
          if (skipBlur.current) {
            skipBlur.current = false;
            return;
          }
          void commit();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            skipBlur.current = true;
            void commit();
          } else if (event.key === "Escape") {
            skipBlur.current = true;
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className={`rep-cell ${source === "self" ? "" : "is-custom"}`}
      disabled={saving}
      title={
        `${value}（${source === "manual" ? "画面で直した値" : source === "ne" ? "NEの代表商品コード" : "商品コードと同じ"}）\n` +
        `押すと編集できます。空欄で保存すると ${fallback} に戻ります`
      }
      onClick={(event) => {
        event.stopPropagation();
        setDraft(source === "self" ? "" : value);
        setEditing(true);
      }}
    >
      <span className="rep-cell-text">{saving ? "保存中…" : value}</span>
      {source === "manual" && !saving && <span className="rep-cell-tag">手動</span>}
      <span className="rep-cell-edit" aria-hidden="true">✎</span>
    </button>
  );
}
