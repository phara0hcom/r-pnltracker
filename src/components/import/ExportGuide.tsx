import type { ReactNode } from 'react'
import styles from './ExportGuide.module.scss'

/** One file: what it brings stays in view, how to get it opens. */
function Guide({ title, brings, children }: { title: ReactNode; brings: string; children: ReactNode }) {
  return (
    <details className={styles.item}>
      <summary className={styles.summary}>
        <span className={styles.title}>{title}</span>
        <span className={styles.brings}>{brings}</span>
      </summary>
      <div className={styles.body}>{children}</div>
    </details>
  )
}

/**
 * Where each importable CSV comes from in Rakuten's site, and the lookalikes
 * that are rejected.
 *
 * The rejected list mirrors `detectFormat` and `import.service.ts` — a file
 * named here as "not imported" must be one the importer actually refuses.
 */
export function ExportGuide() {
  return (
    <section className={styles.guide} aria-labelledby="export-guide">
      <h2 id="export-guide" className={styles.heading}>
        How to download each file from 楽天証券
      </h2>

      <Guide title="取引履歴 — trades" brings="Every buy and sell. Three files: Japanese shares, US shares and funds.">
        <ol className={styles.steps}>
          <li>
            On a computer: 楽天証券 → マイメニュー → <strong>取引履歴</strong>
          </li>
          <li>
            Open each tab in turn: <strong>国内株式</strong>, <strong>米国株式</strong> and{' '}
            <strong>投資信託</strong>
          </li>
          <li>Set the period to cover everything not yet imported</li>
          <li>
            <strong>CSVで保存</strong> on each tab: <code>tradehistory(JP)_…</code>,{' '}
            <code>tradehistory(US)_…</code>, <code>tradehistory(INVST)_…</code>
          </li>
        </ol>
        <p className={styles.note}>
          Export again once recent trades have settled (受渡日). Until then a Japanese trade has no
          commission and a US one a provisional exchange rate; the later file corrects them.
        </p>
      </Guide>

      <Guide
        title="配当金・分配金・利金 — dividends"
        brings="Every dividend and fund payout, US shares included, with the tax and exchange rate Rakuten used."
      >
        <ol className={styles.steps}>
          <li>
            On a computer: 楽天証券 → マイメニュー → <strong>配当金・分配金・利金</strong>
          </li>
          <li>
            <strong>Change the period.</strong> It starts with only about the last month
          </li>
          <li>
            <strong>CSVで保存</strong>: one file, <code>dividendlist_…</code>
          </li>
        </ol>
      </Guide>

      <Guide
        title="取引残高報告書 — monthly statement"
        brings="Month-end holdings, which check the app against Rakuten, and cash in and out. One file per month."
      >
        <ol className={styles.steps}>
          <li>
            On a computer: 楽天証券 → マイメニュー → <strong>取引報告書等（電子書面）</strong>
          </li>
          <li>
            Set 書面の種類 to <strong>取引残高報告書</strong>, then この条件で表示する
          </li>
          <li>
            Download the <strong>CSV</strong>, not the PDF, for each month: <code>…_torizan.csv</code>
          </li>
        </ol>
        <p className={styles.note}>
          It lists some dividends too. They are matched with the dividend list, never counted twice.
        </p>
      </Guide>

      <Guide title="Files not to upload" brings="These look similar but are not imported.">
        <ul className={styles.rejected}>
          <li>
            <strong>取引報告書</strong> (daily, 国内株式 or 外国株式): repeats the trade history
          </li>
          <li>
            <strong>特定口座年間取引報告書</strong>: the yearly tax summary
          </li>
          <li>
            <strong>外国株式 [配当金・還付金]のお知らせ</strong>: the dividend list has the same payments
          </li>
        </ul>
      </Guide>

      <p className={styles.note}>
        Periods may overlap: anything already imported is skipped, and files can be uploaded together
        in any order.
      </p>
    </section>
  )
}
