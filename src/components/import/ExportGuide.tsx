import styles from './ExportGuide.module.scss'

/**
 * Where each importable CSV comes from in Rakuten's site, and the lookalikes
 * that are rejected. Closed by default: it is needed on the first import and
 * rarely after.
 *
 * The rejected list mirrors `detectFormat` and `import.service.ts` — a file
 * named here as "not imported" must be one the importer actually refuses.
 */
export function ExportGuide() {
  return (
    <details className={styles.guide}>
      <summary className={styles.summary}>Where to get these files</summary>

      <div className={styles.body}>
        <section className={styles.block}>
          <h3 className={styles.title}>Trade history — the only source of trades</h3>
          <ol className={styles.steps}>
            <li>楽天証券 → マイメニュー → <strong>取引履歴</strong></li>
            <li>
              Open each tab in turn: <strong>国内株式</strong>, <strong>米国株式</strong> and{' '}
              <strong>投資信託</strong>
            </li>
            <li>Set the period to cover everything not yet imported</li>
            <li>
              <strong>CSVで保存</strong> — one file per tab:{' '}
              <code>tradehistory(JP)_…</code>, <code>tradehistory(US)_…</code>,{' '}
              <code>tradehistory(INVST)_…</code>
            </li>
          </ol>
        </section>

        <section className={styles.block}>
          <h3 className={styles.title}>
            取引残高報告書 — dividends, month-end holdings and cash
          </h3>
          <ol className={styles.steps}>
            <li>楽天証券 → マイメニュー → <strong>取引報告書等（電子書面）</strong></li>
            <li>
              Set 書面の種類 to <strong>取引残高報告書</strong> → この条件で表示する
            </li>
            <li>
              Download the <strong>CSV</strong>, not the PDF, for each month — one file per month
            </li>
          </ol>
          <p className={styles.note}>
            Dividends and fund distributions come only from these, including any paid in dollars that
            the statement lists. Rakuten reports US share dividends in a separate notice, which is
            not imported.
          </p>
        </section>

        <section className={styles.block}>
          <h3 className={styles.title}>Re-exporting</h3>
          <p className={styles.note}>
            Overlapping periods are safe — rows already imported are skipped. A trade exported
            before it settles carries no commission (Japanese) or a provisional FX rate (US);
            exporting again after 受渡日 corrects it in place, shown as Restated in the preview.
          </p>
        </section>

        <section className={styles.block}>
          <h3 className={styles.title}>Not imported</h3>
          <ul className={styles.rejected}>
            <li>
              <strong>取引報告書</strong> (daily, 国内株式 or 外国株式) — duplicates the trade
              history, so it adds nothing
            </li>
            <li>
              <strong>特定口座年間取引報告書</strong> — the yearly tax summary
            </li>
            <li>
              <strong>外国株式 [配当金・還付金]のお知らせ</strong> — the US dividend notice
            </li>
            <li>
              <strong>配当・分配金一覧</strong> (<code>dividendlist_*.csv</code>) — reads as
              &ldquo;Unrecognised file&rdquo;; use the 取引残高報告書 instead
            </li>
          </ul>
        </section>
      </div>
    </details>
  )
}
