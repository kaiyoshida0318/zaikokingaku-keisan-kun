"use client";

import { useRef, useState } from "react";
import { repKey, type ProductRow } from "@/lib/data";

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
 * Enter・欄の外を押す → 保存 / Esc → やめる / 空欄にして保存 → 商品コードと同じに戻す。
 */
export function RepCodeCell({
  value,
  custom,
  fallback,
  onSave,
}: {
  /** 今の代表商品コード */
  value: string;
  /** 自分で決めてある（商品コードと違う） */
  custom: boolean;
  /** 空欄で保存したときに戻る値（商品コード） */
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
    if (repKey(next || fallback) === repKey(value)) return;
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
      className={`rep-cell ${custom ? "is-custom" : ""}`}
      disabled={saving}
      title={`${value}\n押すと代表商品コードを編集できます（空欄にすると商品コードと同じに戻ります）`}
      onClick={(event) => {
        event.stopPropagation();
        setDraft(custom ? value : "");
        setEditing(true);
      }}
    >
      <span className="rep-cell-text">{saving ? "保存中…" : value}</span>
      <span className="rep-cell-edit" aria-hidden="true">✎</span>
    </button>
  );
}
