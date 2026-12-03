"use client";

import { Fragment, ReactNode, useMemo, useState } from "react";
import { defaultRepCode, sortStores, type ProductRow, type RepGroup } from "@/lib/data";
import { count, csvBlob, downloadBlob, todayJst, unitCsv, unitYen, yen } from "@/lib/format";
import { RepCodeCell, RepCodeOptions, type RepChangeHandler } from "./RepCode";
import { ColResizer, MIN_COL_WIDTH, StoreBadge, textCollator, useColumnWidths } from "./views";

type Filter = "stock" | "all" | "grouped";
type SortKey = "rep" | "name" | "count" | "value" | "latest" | "avg" | "qty" | "store" | "status";
type SortDir = "asc" | "desc";

const columns: { key: SortKey; label: string; hint?: string; num?: boolean; firstDir: SortDir; width: number }[] = [
  { key: "rep", label: "代表商品コード", firstDir: "asc", width: 210 },
  { key: "name", label: "商品名", firstDir: "asc", width: 260 },
  { key: "count", label: "商品数", num: true, firstDir: "desc", width: 90 },
  { key: "value", label: "在庫金額", hint: "くくった商品の在庫金額の合計", num: true, firstDir: "desc", width: 130 },
  { key: "latest", label: "最新の便の原価", hint: "くくった商品の「最新の便の原価」の平均（在庫数は考えない）", num: true, firstDir: "desc", width: 140 },
  { key: "avg", label: "平均原価", hint: "くくった商品の「平均原価」の平均（在庫数は考えない）", num: true, firstDir: "desc", width: 110 },
  { key: "qty", label: "在庫数", hint: "くくった商品の在庫数の合計", num: true, firstDir: "desc", width: 100 },
  { key: "store", label: "店舗", firstDir: "asc", width: 130 },
  { key: "status", label: "状態", firstDir: "desc", width: 90 },
];

function compare(a: RepGroup, b: RepGroup, key: SortKey): number {
  switch (key) {
    case "rep": return textCollator.compare(a.key, b.key);
    case "name": return textCollator.compare(a.productName, b.productName);
    case "count": return a.members.length - b.members.length;
    case "value": return a.valueJpy - b.valueJpy;
    case "latest": return (a.latestUnitCost ?? 0) - (b.latestUnitCost ?? 0);
    case "avg": return (a.avgUnitCost ?? 0) - (b.avgUnitCost ?? 0);
    case "qty": return a.qty - b.qty;
    case "store": return textCollator.compare(a.store, b.store);
    case "status": return Number(a.needsReview) - Number(b.needsReview);
  }
}

function nullLast(a: RepGroup, b: RepGroup, key: SortKey): number {
  const pick = (g: RepGroup) => (key === "avg" ? g.avgUnitCost : key === "latest" ? g.latestUnitCost : 0);
  return Number(pick(a) === null) - Number(pick(b) === null);
}

/** 代表商品別：代表商品コードでくくった一覧。在庫数・在庫金額は合計、原価は商品ごとの原価の平均 */
export default function RepProductsView({
  groups,
  products,
  onRepChange,
  top,
}: {
  groups: RepGroup[];
  products: ProductRow[];
  onRepChange: RepChangeHandler;
  top: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("stock");
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: "value", dir: "desc" });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [limit, setLimit] = useState(200);
  const columnWidths = useColumnWidths(
    "zaiko_rep_col_widths",
    Object.fromEntries(columns.map((col) => [col.key, col.width])),
  );
  const fixedWidth = columns.slice(0, -1).reduce((sum, col) => sum + columnWidths.widthOf(col.key), 0);

  function toggleSort(key: SortKey) {
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === "asc" ? "desc" : "asc" }
        : { key, dir: columns.find((col) => col.key === key)?.firstDir ?? "asc" },
    );
  }

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = groups.filter((g) => {
      if (filter === "stock" && g.qty <= 0) return false;
      if (filter === "grouped" && g.members.length < 2) return false;
      if (!q) return true;
      return (
        g.key.includes(q) ||
        g.members.some((row) => row.productCodeLc.includes(q) || row.productName.toLowerCase().includes(q))
      );
    });
    const sign = sort.dir === "asc" ? 1 : -1;
    return filtered.sort(
      (a, b) => nullLast(a, b, sort.key) || sign * compare(a, b, sort.key) || a.key.localeCompare(b.key),
    );
  }, [groups, query, filter, sort]);

  const storeOrder = useMemo(() => {
    const value = new Map<string, number>();
    for (const row of products) value.set(row.store, (value.get(row.store) ?? 0) + row.valueJpy);
    return sortStores(value.keys(), (store) => value.get(store) ?? 0);
  }, [products]);

  const totalValue = rows.reduce((sum, g) => sum + g.valueJpy, 0);
  const totalQty = rows.reduce((sum, g) => sum + g.qty, 0);

  function exportCsv() {
    downloadBlob(
      csvBlob(
        ["代表商品コード", "商品名", "商品数", "商品コード", "店舗", "在庫数", "在庫金額", "平均原価（商品の平均）", "最新の便の原価（商品の平均）", "要確認"],
        rows.map((g) => [
          g.repCode,
          g.productName,
          g.members.length,
          g.members.map((row) => row.productCode).join(" "),
          g.store,
          g.qty,
          Math.round(g.valueJpy),
          unitCsv(g.avgUnitCost),
          unitCsv(g.latestUnitCost),
          g.needsReview ? "要確認" : "",
        ]),
      ),
      `在庫金額_代表商品別_${todayJst()}.csv`,
    );
  }

  return (
    <main className="content">
      {top}
      <RepCodeOptions products={products} />
      <div className="panel">
        <div className="panel-toolbar">
          <h2>🗂 代表商品一覧</h2>
          <div className="search-box">
            <span>⌕</span>
            <input
              type="search"
              placeholder="代表商品コード・商品名で検索..."
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setLimit(200);
              }}
            />
          </div>
          <div className="seg" role="group" aria-label="絞り込み">
            {(
              [
                ["stock", "在庫あり", groups.filter((g) => g.qty > 0).length],
                ["all", "すべて", groups.length],
                ["grouped", "2商品以上", groups.filter((g) => g.members.length > 1).length],
              ] as const
            ).map(([key, label, n]) => (
              <button key={key} type="button" className={filter === key ? "active" : ""} onClick={() => setFilter(key)}>
                {label}
                <span className="seg-cnt">{n}</span>
              </button>
            ))}
          </div>
          <div className="toolbar-spacer" />
          <span className="result-count">
            {count(rows.length)}代表商品・{count(totalQty)}個・{yen(totalValue)}
          </span>
          <button type="button" className="btn-add" onClick={exportCsv} disabled={rows.length === 0} title="絞り込み・並び替えした内容のまま出力します">
            ⤓ CSV出力
          </button>
        </div>
        <p className="panel-note">
          同じ代表商品コードの商品を1行にまとめています。在庫金額・在庫数は合計、原価は商品ごとの原価の平均です。
          行を押すと中の商品が出ます。代表商品コードはNEの代表商品コードを使い、「📦 商品別」か、ここの ✎ から直せます（直した値が優先。「手動」と出ます）。
        </p>
        {rows.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">📭</div>
            <div className="empty-title">{groups.length === 0 ? "まだ便ごとの在庫がありません" : "条件に合う代表商品がありません"}</div>
            {filter === "grouped" && groups.length > 0 && (
              <div className="empty-desc">「📦 商品別」で、同じ商品の型番違いに同じ代表商品コードを付けると、ここにまとまって出ます。</div>
            )}
          </div>
        ) : (
          <div className="tbl-wrap">
            <table className="tbl tbl--resizable" style={{ minWidth: fixedWidth + MIN_COL_WIDTH + 30 }}>
              <colgroup>
                {columns.map((col, i) => (
                  <col key={col.key} style={i === columns.length - 1 ? undefined : { width: columnWidths.widthOf(col.key) }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  {columns.map((col, i) => {
                    const active = sort.key === col.key;
                    return (
                      <th
                        key={col.key}
                        className={col.num ? "num" : undefined}
                        aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                      >
                        <button
                          type="button"
                          className={`th-sort ${active ? "is-active" : ""}`}
                          onClick={() => toggleSort(col.key)}
                          title={col.hint ?? `${col.label}で並び替え`}
                        >
                          {col.label}
                          <span className="th-sort-icon" aria-hidden="true">
                            {active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}
                          </span>
                        </button>
                        {i !== columns.length - 1 && (
                          <ColResizer
                            label={col.label}
                            onStart={(event) => columnWidths.startResize(col.key, event)}
                            onReset={() => columnWidths.reset(col.key)}
                          />
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, limit).map((g) => {
                  const isOpen = expanded === g.key;
                  const single = g.members.length === 1;
                  return (
                    <Fragment key={g.key}>
                      <tr className={`row-clickable ${isOpen ? "is-open" : ""}`} onClick={() => setExpanded(isOpen ? null : g.key)}>
                        <td className="code">
                          <span className="rep-cell-wrap">
                            <span className="chevron" aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
                            <RepCodeCell
                              value={g.repCode}
                              source={single ? g.members[0].repSource : g.members.some((row) => row.repSource === "manual") ? "manual" : "ne"}
                              fallback={single ? defaultRepCode(g.members[0]) : g.repCode}
                              onSave={(rep) => onRepChange(g.members, rep)}
                            />
                          </span>
                        </td>
                        <td className="name" title={g.productName}>{g.productName}</td>
                        <td className="num">{single ? <span className="muted">1</span> : count(g.members.length)}</td>
                        <td className="num strong">{yen(g.valueJpy)}</td>
                        <td className="num">{unitYen(g.latestUnitCost)}</td>
                        <td className="num">{unitYen(g.avgUnitCost)}</td>
                        <td className="num">{count(g.qty)}</td>
                        <td><StoreBadge store={g.store} order={storeOrder} /></td>
                        <td>{g.needsReview ? <span className="status warn">要確認</span> : <span className="status success">OK</span>}</td>
                      </tr>
                      {isOpen && (
                        <tr className="detail-row">
                          <td colSpan={columns.length}>
                            <div className="rep-members">
                              <table className="tbl tbl--inner">
                                <thead>
                                  <tr>
                                    <th>商品コード</th>
                                    <th>商品名</th>
                                    <th className="num">在庫金額</th>
                                    <th className="num">最新の便の原価</th>
                                    <th className="num">平均原価</th>
                                    <th className="num">在庫数</th>
                                    <th>店舗</th>
                                    <th />
                                  </tr>
                                </thead>
                                <tbody>
                                  {g.members.map((row) => (
                                    <tr key={row.productCodeLc}>
                                      <td className="code">{row.productCode}</td>
                                      <td className="name" title={row.productName}>{row.productName}</td>
                                      <td className="num">{yen(row.valueJpy)}</td>
                                      <td className="num">{unitYen(row.latestUnitCost)}</td>
                                      <td className="num">{unitYen(row.avgUnitCost)}</td>
                                      <td className="num">{count(row.qty)}</td>
                                      <td><StoreBadge store={row.store} order={storeOrder} /></td>
                                      <td>
                                        {row.productCodeLc !== g.key && (
                                          <button
                                            type="button"
                                            className="text-btn"
                                            title={`${row.productCode} をこの代表商品から外す（代表商品コードを商品コードと同じにする）`}
                                            onClick={() => void onRepChange([row], row.productCode)}
                                          >
                                            外す
                                          </button>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            {rows.length > limit && (
              <button type="button" className="more" onClick={() => setLimit((v) => v + 500)}>
                さらに表示（残り {count(rows.length - limit)}件）
              </button>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

